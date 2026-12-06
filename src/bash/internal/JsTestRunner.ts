import type * as Command from '../Command.ts'
import type * as FileSystem from '../FileSystem.ts'
import { decode, encode } from './Fs.ts'

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'pending'

export type TestCaseResult = {
  duration: number
  file: string
  message?: string | undefined
  name: string
  status: TestStatus
  suite: string
}

export type TestSuiteResult = {
  duration: number
  file: string
  name: string
  tests: TestCaseResult[]
}

export type MockCall = {
  args: unknown[]
  error?: unknown
  result?: unknown
  type: 'return' | 'throw'
}

export type MockFn = ((...args: unknown[]) => unknown) & {
  _isMockFunction: true
  mock: {
    calls: unknown[][]
    instances: unknown[]
    lastCall?: unknown[] | undefined
    results: Array<{ type: 'return' | 'throw'; value: unknown }>
  }
  mockClear(): MockFn
  mockImplementation(fn: (...args: unknown[]) => unknown): MockFn
  mockImplementationOnce(fn: (...args: unknown[]) => unknown): MockFn
  mockName(name: string): MockFn
  mockRejectedValue(val: unknown): MockFn
  mockRejectedValueOnce(val: unknown): MockFn
  mockReset(): MockFn
  mockResolvedValue(val: unknown): MockFn
  mockResolvedValueOnce(val: unknown): MockFn
  mockRestore(): void
  mockReturnThis(): MockFn
  mockReturnValue(val: unknown): MockFn
  mockReturnValueOnce(val: unknown): MockFn
  getMockName(): string
}

const ASYMMETRIC = Symbol('asymmetricMatcher')
type AsymmetricMatcher = {
  [ASYMMETRIC]: true
  asymmetricMatch(other: unknown): boolean
  describe(): string
}

function isAsymmetric(v: unknown): v is AsymmetricMatcher {
  return typeof v === 'object' && v !== null && ASYMMETRIC in v
}

function makeAsymmetric(describe: string, fn: (other: unknown) => boolean): AsymmetricMatcher {
  return {
    [ASYMMETRIC]: true,
    asymmetricMatch: fn,
    describe: () => describe,
  }
}

export function deepEqual(a: unknown, b: unknown, strict = false): boolean {
  if (isAsymmetric(b)) return b.asymmetricMatch(a)
  if (isAsymmetric(a)) return a.asymmetricMatch(b)
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (a instanceof RegExp && b instanceof RegExp)
    return a.source === b.source && a.flags === b.flags
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false
    for (const [k, v] of a) if (!b.has(k) || !deepEqual(v, b.get(k), strict)) return false
    return true
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false
    for (const v of a) {
      if (b.has(v)) continue
      let found = false
      for (const bv of b)
        if (deepEqual(v, bv, strict)) {
          found = true
          break
        }
      if (!found) return false
    }
    return true
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i], strict)) return false
    return true
  }
  if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA).filter((k) => strict || recA[k] !== undefined)
  const keysB = Object.keys(recB).filter((k) => strict || recB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (strict && !Object.hasOwn(recB, k)) return false
    if (!deepEqual(recA[k], recB[k], strict)) return false
  }
  return true
}

function matchObject(actual: unknown, expected: unknown): boolean {
  if (isAsymmetric(expected)) return expected.asymmetricMatch(actual)
  if (expected === null || typeof expected !== 'object') return deepEqual(actual, expected)
  if (actual === null || typeof actual !== 'object') return false
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false
    return expected.every((item, i) => matchObject(actual[i], item))
  }
  const recA = actual as Record<string, unknown>
  const recE = expected as Record<string, unknown>
  for (const [k, v] of Object.entries(recE)) {
    if (!(k in recA)) return false
    if (!matchObject(recA[k], v)) return false
  }
  return true
}

function fmt(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined)
    return String(v)
  if (v instanceof Error) return v.name + ': ' + v.message
  if (v instanceof RegExp) return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

function getPathValue(
  obj: unknown,
  path: string | readonly string[],
): { exists: boolean; value: unknown } {
  const parts = Array.isArray(path)
    ? path
    : String(path)
        .replace(/[(d+)]/g, '.$1')
        .split('.')
        .filter(Boolean)
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || cur === undefined || (typeof cur !== 'object' && typeof cur !== 'function'))
      return { exists: false, value: undefined }
    if (!(part in (cur as Record<string, unknown>))) return { exists: false, value: undefined }
    cur = (cur as Record<string, unknown>)[part]
  }
  return { exists: true, value: cur }
}

export type TestApi = ReturnType<typeof createTestApi>

export function createTestApi() {
  type Hook = () => Promise<void> | void
  type SuiteNode = {
    afterAll: Hook[]
    afterEach: Hook[]
    beforeAll: Hook[]
    beforeEach: Hook[]
    children: SuiteNode[]
    name: string
    only: boolean
    skip: boolean
    tests: Array<{
      fails: boolean
      fn?: Hook | undefined
      name: string
      only: boolean
      skip: boolean
      timeout?: number | undefined
      todo: boolean
    }>
  }

  const makeSuite = (name: string, skip = false, only = false): SuiteNode => ({
    afterAll: [],
    afterEach: [],
    beforeAll: [],
    beforeEach: [],
    children: [],
    name,
    only,
    skip,
    tests: [],
  })

  let rootSuite = makeSuite('')
  let currentSuite = rootSuite
  const allMocks = new Set<MockFn>()
  const restorers: Array<() => void> = []
  const customMatchers: Record<
    string,
    (received: unknown, ...args: unknown[]) => { message: () => string; pass: boolean }
  > = {}
  let expectedAssertions: number | null = null
  let actualAssertions = 0
  let softErrors: Error[] = []

  // Fake timers support
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const realDate = globalThis.Date
  let fakeNow = Date.now()
  let usingFakeTimers = false
  let nextTimerId = 1
  type FakeTimer = {
    cb: () => void
    id: number
    interval?: number | undefined
    when: number
  }
  const fakeTimers = new Map<number, FakeTimer>()

  const timerSetTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (!usingFakeTimers) return realSetTimeout(fn, ms, ...args)
    const id = nextTimerId++
    fakeTimers.set(id, { cb: () => fn(...args), id, when: fakeNow + Math.max(0, Number(ms) || 0) })
    return id
  }
  const timerClearTimeout = (id: unknown) => {
    if (!usingFakeTimers) return realClearTimeout(id as ReturnType<typeof setTimeout>)
    fakeTimers.delete(Number(id))
  }
  const timerSetInterval = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    if (!usingFakeTimers) return realSetInterval(fn, ms, ...args)
    const id = nextTimerId++
    const delay = Math.max(1, Number(ms) || 1)
    fakeTimers.set(id, { cb: () => fn(...args), id, interval: delay, when: fakeNow + delay })
    return id
  }
  const timerClearInterval = (id: unknown) => {
    if (!usingFakeTimers) return realClearInterval(id as ReturnType<typeof setInterval>)
    fakeTimers.delete(Number(id))
  }

  const useFakeTimers = () => {
    if (usingFakeTimers) return viObj
    usingFakeTimers = true
    fakeNow = realDate.now()
    fakeTimers.clear()
    return viObj
  }

  const useRealTimers = () => {
    if (!usingFakeTimers) return viObj
    usingFakeTimers = false
    fakeTimers.clear()
    return viObj
  }

  const advanceTimersByTime = (ms: number) => {
    const target = fakeNow + ms
    let safety = 0
    while (safety++ < 10_000) {
      let earliest: FakeTimer | undefined
      for (const t of fakeTimers.values()) {
        if (t.when <= target && (!earliest || t.when < earliest.when)) earliest = t
      }
      if (!earliest) break
      fakeNow = earliest.when
      if (earliest.interval !== undefined) earliest.when = fakeNow + earliest.interval
      else fakeTimers.delete(earliest.id)
      earliest.cb()
    }
    fakeNow = target
    return viObj
  }

  const advanceTimersByTimeAsync = async (ms: number) => {
    const target = fakeNow + ms
    let safety = 0
    while (safety++ < 10_000) {
      let earliest: FakeTimer | undefined
      for (const t of fakeTimers.values()) {
        if (t.when <= target && (!earliest || t.when < earliest.when)) earliest = t
      }
      if (!earliest) break
      fakeNow = earliest.when
      if (earliest.interval !== undefined) earliest.when = fakeNow + earliest.interval
      else fakeTimers.delete(earliest.id)
      earliest.cb()
      await Promise.resolve()
      await Promise.resolve()
    }
    fakeNow = target
    return viObj
  }

  const runAllTimers = () => {
    let safety = 0
    while (fakeTimers.size > 0 && safety++ < 10_000) {
      let earliest: FakeTimer | undefined
      for (const t of fakeTimers.values()) {
        if (!earliest || t.when < earliest.when) earliest = t
      }
      if (!earliest) break
      fakeNow = earliest.when
      fakeTimers.delete(earliest.id)
      earliest.cb()
    }
    return viObj
  }

  const runOnlyPendingTimers = () => {
    const pending = [...fakeTimers.values()].sort((a, b) => a.when - b.when)
    for (const t of pending) {
      if (!fakeTimers.has(t.id)) continue
      fakeNow = Math.max(fakeNow, t.when)
      if (t.interval !== undefined) t.when = fakeNow + t.interval
      else fakeTimers.delete(t.id)
      t.cb()
    }
    return viObj
  }

  const createMockFn = (
    initialImpl?: (...args: unknown[]) => unknown,
    restore?: () => void,
  ): MockFn => {
    let impl = initialImpl
    const onceImpls: Array<(...args: unknown[]) => unknown> = []
    let name = 'vi.fn()'
    const mockState: MockFn['mock'] = {
      calls: [],
      instances: [],
      lastCall: undefined,
      results: [],
    }
    const fn = function (this: unknown, ...args: unknown[]) {
      mockState.calls.push(args)
      mockState.instances.push(this)
      mockState.lastCall = args
      const active = onceImpls.length ? onceImpls.shift()! : impl
      try {
        const value = active ? active.apply(this, args) : undefined
        mockState.results.push({ type: 'return', value })
        return value
      } catch (err) {
        mockState.results.push({ type: 'throw', value: err })
        throw err
      }
    } as unknown as MockFn

    fn._isMockFunction = true
    fn.mock = mockState
    fn.getMockName = () => name
    fn.mockName = (n: string) => {
      name = n
      return fn
    }
    fn.mockClear = () => {
      mockState.calls.length = 0
      mockState.instances.length = 0
      mockState.results.length = 0
      mockState.lastCall = undefined
      return fn
    }
    fn.mockReset = () => {
      fn.mockClear()
      onceImpls.length = 0
      impl = undefined
      return fn
    }
    fn.mockRestore = () => {
      fn.mockReset()
      restore?.()
    }
    fn.mockImplementation = (next) => {
      impl = next
      return fn
    }
    fn.mockImplementationOnce = (next) => {
      onceImpls.push(next)
      return fn
    }
    fn.mockReturnValue = (val) => fn.mockImplementation(() => val)
    fn.mockReturnValueOnce = (val) => fn.mockImplementationOnce(() => val)
    fn.mockReturnThis = () =>
      fn.mockImplementation(function (this: unknown) {
        return this
      })
    fn.mockResolvedValue = (val) => fn.mockImplementation(() => Promise.resolve(val))
    fn.mockResolvedValueOnce = (val) => fn.mockImplementationOnce(() => Promise.resolve(val))
    fn.mockRejectedValue = (val) => fn.mockImplementation(() => Promise.reject(val))
    fn.mockRejectedValueOnce = (val) => fn.mockImplementationOnce(() => Promise.reject(val))
    allMocks.add(fn)
    return fn
  }

  const spyOn = (obj: Record<string, unknown>, key: string): MockFn => {
    const hadOwn = Object.hasOwn(obj, key)
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    const original = obj[key]
    const restore = () => {
      if (hadOwn && desc) Object.defineProperty(obj, key, desc)
      else delete obj[key]
    }
    const spy = createMockFn(
      typeof original === 'function'
        ? function (this: unknown, ...a: unknown[]) {
            return (original as (...x: unknown[]) => unknown).apply(this, a)
          }
        : undefined,
      restore,
    )
    obj[key] = spy
    restorers.push(restore)
    return spy
  }

  const stubbedGlobals = new Map<string, { existed: boolean; value: unknown }>()
  const viObj = {
    advanceTimersByTime,
    advanceTimersByTimeAsync,
    clearAllMocks: () => {
      for (const m of allMocks) m.mockClear()
      return viObj
    },
    doMock: () => viObj,
    fn: (impl?: (...args: unknown[]) => unknown) => createMockFn(impl),
    isMockFunction: (v: unknown): v is MockFn =>
      typeof v === 'function' && (v as MockFn)._isMockFunction === true,
    mock: () => viObj,
    resetAllMocks: () => {
      for (const m of allMocks) m.mockReset()
      return viObj
    },
    restoreAllMocks: () => {
      for (const m of allMocks) m.mockRestore()
      while (restorers.length) restorers.pop()!()
      return viObj
    },
    runAllTimers,
    runAllTimersAsync: async () => {
      runAllTimers()
      await Promise.resolve()
      return viObj
    },
    runOnlyPendingTimers,
    setSystemTime: (t: Date | number | string) => {
      fakeNow = new realDate(t).getTime()
      return viObj
    },
    spyOn,
    stubGlobal: (name: string, value: unknown) => {
      const g = globalThis as Record<string, unknown>
      if (!stubbedGlobals.has(name))
        stubbedGlobals.set(name, { existed: name in g, value: g[name] })
      g[name] = value
      return viObj
    },
    unmock: () => viObj,
    unstubAllGlobals: () => {
      const g = globalThis as Record<string, unknown>
      for (const [k, prev] of stubbedGlobals) {
        if (prev.existed) g[k] = prev.value
        else delete g[k]
      }
      stubbedGlobals.clear()
      return viObj
    },
    useFakeTimers,
    useRealTimers,
  }

  const createMatcherSet = (actual: unknown, inverted: boolean, soft: boolean) => {
    const check = (pass: boolean, msg: string) => {
      actualAssertions++
      const ok = inverted ? !pass : pass
      if (!ok) {
        const err = new Error(inverted ? 'Expected NOT: ' + msg : msg)
        if (soft) softErrors.push(err)
        else throw err
      }
    }

    const matchers: Record<string, unknown> = {
      toBe: (expected: unknown) =>
        check(Object.is(actual, expected), 'Expected ' + fmt(actual) + ' to be ' + fmt(expected)),
      toBeCloseTo: (expected: number, precision = 2) => {
        const diff = Math.abs(Number(actual) - expected)
        const pass = diff < Math.pow(10, -precision) / 2
        check(pass, 'Expected ' + fmt(actual) + ' to be close to ' + expected)
      },
      toBeDefined: () => check(actual !== undefined, 'Expected value to be defined'),
      toBeFalsy: () => check(!actual, 'Expected ' + fmt(actual) + ' to be falsy'),
      toBeGreaterThan: (n: number | bigint) =>
        check((actual as number) > (n as number), 'Expected ' + fmt(actual) + ' > ' + String(n)),
      toBeGreaterThanOrEqual: (n: number | bigint) =>
        check((actual as number) >= (n as number), 'Expected ' + fmt(actual) + ' >= ' + String(n)),
      toBeInstanceOf: (ctor: new (...a: unknown[]) => unknown) =>
        check(
          actual instanceof ctor,
          'Expected ' + fmt(actual) + ' to be instance of ' + ctor?.name,
        ),
      toBeLessThan: (n: number | bigint) =>
        check((actual as number) < (n as number), 'Expected ' + fmt(actual) + ' < ' + String(n)),
      toBeLessThanOrEqual: (n: number | bigint) =>
        check((actual as number) <= (n as number), 'Expected ' + fmt(actual) + ' <= ' + String(n)),
      toBeNaN: () => check(Number.isNaN(actual), 'Expected ' + fmt(actual) + ' to be NaN'),
      toBeNull: () => check(actual === null, 'Expected ' + fmt(actual) + ' to be null'),
      toBeTruthy: () => check(Boolean(actual), 'Expected ' + fmt(actual) + ' to be truthy'),
      toBeTypeOf: (t: string) =>
        check(typeof actual === t, 'Expected typeof ' + fmt(actual) + ' to be ' + t),
      toBeUndefined: () =>
        check(actual === undefined, 'Expected ' + fmt(actual) + ' to be undefined'),
      toContain: (item: unknown) => {
        const pass =
          typeof actual === 'string'
            ? actual.includes(String(item))
            : Array.isArray(actual)
              ? actual.includes(item)
              : actual instanceof Set
                ? actual.has(item)
                : false
        check(pass, 'Expected ' + fmt(actual) + ' to contain ' + fmt(item))
      },
      toContainEqual: (item: unknown) => {
        const items = Array.isArray(actual) ? actual : actual instanceof Set ? [...actual] : []
        check(
          items.some((el) => deepEqual(el, item)),
          'Expected ' + fmt(actual) + ' to contain equal ' + fmt(item),
        )
      },
      toEqual: (expected: unknown) =>
        check(
          deepEqual(actual, expected, false),
          'Expected ' + fmt(actual) + ' to equal ' + fmt(expected),
        ),
      toHaveBeenCalled: () => {
        const m = actual as MockFn
        check(Boolean(m?.mock && m.mock.calls.length > 0), 'Expected mock to have been called')
      },
      toHaveBeenCalledTimes: (n: number) => {
        const m = actual as MockFn
        const len = m?.mock?.calls.length ?? -1
        check(len === n, 'Expected mock to have been called ' + n + ' times, got ' + len)
      },
      toHaveBeenCalledWith: (...expectedArgs: unknown[]) => {
        const m = actual as MockFn
        const calls = m?.mock?.calls ?? []
        check(
          calls.some((c) => deepEqual(c, expectedArgs)),
          'Expected mock to have been called with ' + fmt(expectedArgs),
        )
      },
      toHaveBeenLastCalledWith: (...expectedArgs: unknown[]) => {
        const m = actual as MockFn
        const last = m?.mock?.lastCall
        check(
          last !== undefined && deepEqual(last, expectedArgs),
          'Expected last call ' + fmt(last) + ' to equal ' + fmt(expectedArgs),
        )
      },
      toHaveBeenNthCalledWith: (nth: number, ...expectedArgs: unknown[]) => {
        const m = actual as MockFn
        const call = m?.mock?.calls[nth - 1]
        check(
          call !== undefined && deepEqual(call, expectedArgs),
          'Expected call #' + nth + ' ' + fmt(call) + ' to equal ' + fmt(expectedArgs),
        )
      },
      toHaveLength: (n: number) => {
        const len =
          actual !== null &&
          actual !== undefined &&
          typeof (actual as { length?: unknown }).length === 'number'
            ? (actual as { length: number }).length
            : actual instanceof Set || actual instanceof Map
              ? actual.size
              : -1
        check(len === n, 'Expected length ' + len + ' to be ' + n)
      },
      toHaveProperty: (path: string | readonly string[], expectedVal?: unknown) => {
        const res = getPathValue(actual, path)
        const pass =
          arguments.length >= 2 ? res.exists && deepEqual(res.value, expectedVal) : res.exists
        check(
          pass,
          'Expected property ' +
            fmt(path) +
            (arguments.length >= 2 ? ' = ' + fmt(expectedVal) : ''),
        )
      },
      toHaveReturned: () => {
        const m = actual as MockFn
        const ok = (m?.mock?.results ?? []).some((r) => r.type === 'return')
        check(ok, 'Expected mock to have returned')
      },
      toHaveReturnedTimes: (n: number) => {
        const m = actual as MockFn
        const count = (m?.mock?.results ?? []).filter((r) => r.type === 'return').length
        check(count === n, 'Expected mock to return ' + n + ' times, got ' + count)
      },
      toHaveReturnedWith: (expected: unknown) => {
        const m = actual as MockFn
        const ok = (m?.mock?.results ?? []).some(
          (r) => r.type === 'return' && deepEqual(r.value, expected),
        )
        check(ok, 'Expected mock to have returned ' + fmt(expected))
      },
      toMatch: (pattern: RegExp | string) => {
        const str = String(actual)
        const pass = typeof pattern === 'string' ? str.includes(pattern) : pattern.test(str)
        check(pass, 'Expected ' + fmt(str) + ' to match ' + fmt(pattern))
      },
      toMatchInlineSnapshot: (expected?: string) => {
        if (expected === undefined) return
        const norm = (s: string) => s.trim().replace(/^["'`]|["'`]$/g, '')
        const actStr = typeof actual === 'string' ? actual : fmt(actual)
        check(
          norm(actStr) === norm(expected) || actStr === expected,
          'Snapshot mismatch: ' + fmt(actStr) + ' vs ' + fmt(expected),
        )
      },
      toMatchObject: (expected: Record<string, unknown>) =>
        check(
          matchObject(actual, expected),
          'Expected ' + fmt(actual) + ' to match object ' + fmt(expected),
        ),
      toSatisfy: (pred: (v: unknown) => boolean) =>
        check(Boolean(pred(actual)), 'Expected ' + fmt(actual) + ' to satisfy predicate'),
      toStrictEqual: (expected: unknown) =>
        check(
          deepEqual(actual, expected, true),
          'Expected ' + fmt(actual) + ' to strictly equal ' + fmt(expected),
        ),
      toThrow: (expected?: Error | RegExp | string | (new (...a: unknown[]) => Error)) => {
        let threw = false
        let caught: unknown
        try {
          if (typeof actual === 'function') (actual as () => unknown)()
          else {
            threw = true
            caught = actual
          }
        } catch (err) {
          threw = true
          caught = err
        }
        let pass = threw
        if (pass && expected !== undefined) {
          const msg = caught instanceof Error ? caught.message : String(caught)
          if (typeof expected === 'string') pass = msg.includes(expected)
          else if (expected instanceof RegExp) pass = expected.test(msg)
          else if (typeof expected === 'function') pass = caught instanceof expected
          else if (expected instanceof Error) pass = msg === expected.message
        }
        check(pass, 'Expected function to throw' + (expected ? ' ' + fmt(expected) : ''))
      },
    }
    matchers['toThrowError'] = matchers['toThrow']

    for (const [name, fn] of Object.entries(customMatchers)) {
      matchers[name] = (...args: unknown[]) => {
        const res = fn(actual, ...args)
        check(res.pass, res.message())
      }
    }

    if (!inverted) {
      Object.defineProperty(matchers, 'not', {
        get: () => createMatcherSet(actual, true, soft),
      })
      Object.defineProperty(matchers, 'resolves', {
        get: () => {
          const wrapAsync = (inv: boolean): Record<string, unknown> => {
            const proxy: Record<string, unknown> = {}
            for (const key of Object.keys(createMatcherSet(undefined, inv, soft))) {
              proxy[key] = async (...args: unknown[]) => {
                const resolved = await Promise.resolve(actual)
                const inner = createMatcherSet(resolved, inv, soft)
                return (inner[key] as (...a: unknown[]) => unknown)(...args)
              }
            }
            if (!inv) Object.defineProperty(proxy, 'not', { get: () => wrapAsync(true) })
            return proxy
          }
          return wrapAsync(false)
        },
      })
      Object.defineProperty(matchers, 'rejects', {
        get: () => {
          const wrapAsync = (inv: boolean): Record<string, unknown> => {
            const proxy: Record<string, unknown> = {}
            for (const key of Object.keys(createMatcherSet(undefined, inv, soft))) {
              proxy[key] = async (...args: unknown[]) => {
                let rejected = false
                let reason: unknown
                try {
                  await Promise.resolve(actual)
                } catch (err) {
                  rejected = true
                  reason = err
                }
                if (!rejected) throw new Error('Expected promise to reject, but it resolved')
                const inner = createMatcherSet(
                  key === 'toThrow' || key === 'toThrowError'
                    ? () => {
                        throw reason
                      }
                    : reason,
                  inv,
                  soft,
                )
                return (inner[key] as (...a: unknown[]) => unknown)(...args)
              }
            }
            if (!inv) Object.defineProperty(proxy, 'not', { get: () => wrapAsync(true) })
            return proxy
          }
          return wrapAsync(false)
        },
      })
    }

    return matchers
  }

  const expectFn = Object.assign((actual: unknown) => createMatcherSet(actual, false, false), {
    any: (ctor: unknown) =>
      makeAsymmetric('Any<' + String((ctor as { name?: string })?.name ?? ctor) + '>', (other) => {
        if (ctor === String) return typeof other === 'string' || other instanceof String
        if (ctor === Number) return typeof other === 'number' || other instanceof Number
        if (ctor === Boolean) return typeof other === 'boolean' || other instanceof Boolean
        if (ctor === Function) return typeof other === 'function'
        if (ctor === Object) return typeof other === 'object' && other !== null
        if (ctor === Array) return Array.isArray(other)
        if (ctor === Symbol) return typeof other === 'symbol'
        if (ctor === BigInt) return typeof other === 'bigint'
        return (
          typeof ctor === 'function' && other instanceof (ctor as new (...a: unknown[]) => unknown)
        )
      }),
    anything: () => makeAsymmetric('Anything', (other) => other !== null && other !== undefined),
    arrayContaining: (expected: unknown[]) =>
      makeAsymmetric(
        'ArrayContaining',
        (other) =>
          Array.isArray(other) && expected.every((e) => other.some((o) => deepEqual(o, e))),
      ),
    assertions: (n: number) => {
      expectedAssertions = n
    },
    closeTo: (num: number, digits = 2) =>
      makeAsymmetric(
        'CloseTo<' + num + '>',
        (other) => typeof other === 'number' && Math.abs(other - num) < Math.pow(10, -digits) / 2,
      ),
    extend: (
      extra: Record<
        string,
        (received: unknown, ...args: unknown[]) => { message: () => string; pass: boolean }
      >,
    ) => {
      Object.assign(customMatchers, extra)
    },
    fail: (msg?: string) => {
      throw new Error(msg ?? 'expect.fail()')
    },
    hasAssertions: () => {
      if (expectedAssertions === null) expectedAssertions = -1
    },
    objectContaining: (expected: Record<string, unknown>) =>
      makeAsymmetric('ObjectContaining', (other) => matchObject(other, expected)),
    soft: (actual: unknown) => createMatcherSet(actual, false, true),
    stringContaining: (sub: string) =>
      makeAsymmetric(
        'StringContaining',
        (other) => typeof other === 'string' && other.includes(sub),
      ),
    stringMatching: (pat: RegExp | string) =>
      makeAsymmetric(
        'StringMatching',
        (other) =>
          typeof other === 'string' &&
          (typeof pat === 'string' ? other.includes(pat) : pat.test(other)),
      ),
  })

  const formatEachName = (template: string, row: unknown, idx: number): string => {
    const args = Array.isArray(row) ? row : [row]
    let pos = 0
    return template
      .replace(/%#/g, String(idx))
      .replace(/%[sdifjoOp]/g, () => String(args[pos++] ?? ''))
      .replace(/$([a-zA-Z0-9_]+)/g, (_, k: string) =>
        row && typeof row === 'object' ? String((row as Record<string, unknown>)[k] ?? '') : '',
      )
  }

  const addSuite = (name: string, fn: () => void, skip = false, only = false) => {
    const child = makeSuite(String(name), skip, only)
    currentSuite.children.push(child)
    const prev = currentSuite
    currentSuite = child
    try {
      fn()
    } finally {
      currentSuite = prev
    }
  }

  const makeDescribe = (skip = false, only = false) => {
    const fn = Object.assign((name: string, body: () => void) => addSuite(name, body, skip, only), {
      concurrent: (name: string, body: () => void) => addSuite(name, body, skip, only),
      each: (cases: unknown[]) => (name: string, body: (...a: unknown[]) => void) => {
        cases.forEach((row, idx) => {
          const args = Array.isArray(row) ? row : [row]
          addSuite(formatEachName(name, row, idx), () => body(...args), skip, only)
        })
      },
      only: (name: string, body: () => void) => addSuite(name, body, false, true),
      runIf: (cond: boolean) => (cond ? makeDescribe(skip, only) : makeDescribe(true, false)),
      sequential: (name: string, body: () => void) => addSuite(name, body, skip, only),
      skip: (name: string, body: () => void) => addSuite(name, body, true, false),
      skipIf: (cond: boolean) => (cond ? makeDescribe(true, false) : makeDescribe(skip, only)),
    })
    return fn
  }

  const addTest = (
    name: string,
    fnOrOpts?: Hook | { timeout?: number },
    maybeFn?: Hook | number,
    opts: { fails?: boolean; only?: boolean; skip?: boolean; todo?: boolean } = {},
  ) => {
    const fn =
      typeof fnOrOpts === 'function'
        ? fnOrOpts
        : typeof maybeFn === 'function'
          ? maybeFn
          : undefined
    const timeout =
      typeof maybeFn === 'number'
        ? maybeFn
        : fnOrOpts && typeof fnOrOpts === 'object'
          ? fnOrOpts.timeout
          : undefined
    currentSuite.tests.push({
      fails: Boolean(opts.fails),
      fn,
      name: String(name),
      only: Boolean(opts.only),
      skip: Boolean(opts.skip),
      timeout,
      todo: Boolean(opts.todo),
    })
  }

  const makeTest = (opts: { fails?: boolean; only?: boolean; skip?: boolean } = {}) => {
    const fn = Object.assign(
      (name: string, fnOrOpts?: Hook | { timeout?: number }, maybeFn?: Hook | number) =>
        addTest(name, fnOrOpts, maybeFn, opts),
      {
        concurrent: (
          name: string,
          fnOrOpts?: Hook | { timeout?: number },
          maybeFn?: Hook | number,
        ) => addTest(name, fnOrOpts, maybeFn, opts),
        each:
          (cases: unknown[]) => (name: string, body: (...a: unknown[]) => Promise<void> | void) => {
            cases.forEach((row, idx) => {
              const args = Array.isArray(row) ? row : [row]
              addTest(formatEachName(name, row, idx), () => body(...args), undefined, opts)
            })
          },
        fails: (name: string, fnOrOpts?: Hook | { timeout?: number }, maybeFn?: Hook | number) =>
          addTest(name, fnOrOpts, maybeFn, { ...opts, fails: true }),
        only: (name: string, fnOrOpts?: Hook | { timeout?: number }, maybeFn?: Hook | number) =>
          addTest(name, fnOrOpts, maybeFn, { ...opts, only: true, skip: false }),
        runIf: (cond: boolean) => (cond ? makeTest(opts) : makeTest({ ...opts, skip: true })),
        sequential: (
          name: string,
          fnOrOpts?: Hook | { timeout?: number },
          maybeFn?: Hook | number,
        ) => addTest(name, fnOrOpts, maybeFn, opts),
        skip: (name: string, fnOrOpts?: Hook | { timeout?: number }, maybeFn?: Hook | number) =>
          addTest(name, fnOrOpts, maybeFn, { ...opts, skip: true }),
        skipIf: (cond: boolean) => (cond ? makeTest({ ...opts, skip: true }) : makeTest(opts)),
        todo: (name: string) => addTest(name, undefined, undefined, { todo: true }),
      },
    )
    return fn
  }

  const describe = makeDescribe()
  const test = makeTest()
  const it = test
  const beforeAll = (fn: Hook) => {
    currentSuite.beforeAll.push(fn)
  }
  const afterAll = (fn: Hook) => {
    currentSuite.afterAll.push(fn)
  }
  const beforeEach = (fn: Hook) => {
    currentSuite.beforeEach.push(fn)
  }
  const afterEach = (fn: Hook) => {
    currentSuite.afterEach.push(fn)
  }

  const assertObj = Object.assign(
    (cond: unknown, msg?: string) => {
      if (!cond) throw new Error(msg ?? 'Assertion failed')
    },
    {
      deepEqual: (a: unknown, b: unknown, msg?: string) => {
        if (!deepEqual(a, b, false))
          throw new Error(msg ?? 'Expected ' + fmt(a) + ' deepEqual ' + fmt(b))
      },
      deepStrictEqual: (a: unknown, b: unknown, msg?: string) => {
        if (!deepEqual(a, b, true))
          throw new Error(msg ?? 'Expected ' + fmt(a) + ' deepStrictEqual ' + fmt(b))
      },
      equal: (a: unknown, b: unknown, msg?: string) => {
        if (a != b) throw new Error(msg ?? 'Expected ' + fmt(a) + ' == ' + fmt(b))
      },
      fail: (msg?: string) => {
        throw new Error(msg ?? 'assert.fail()')
      },
      isFalse: (v: unknown, msg?: string) => {
        if (v !== false) throw new Error(msg ?? 'Expected false')
      },
      isTrue: (v: unknown, msg?: string) => {
        if (v !== true) throw new Error(msg ?? 'Expected true')
      },
      ok: (v: unknown, msg?: string) => {
        if (!v) throw new Error(msg ?? 'Expected truthy')
      },
      strictEqual: (a: unknown, b: unknown, msg?: string) => {
        if (!Object.is(a, b)) throw new Error(msg ?? 'Expected ' + fmt(a) + ' === ' + fmt(b))
      },
      throws: (fn: () => unknown, msg?: string) => {
        let threw = false
        try {
          fn()
        } catch {
          threw = true
        }
        if (!threw) throw new Error(msg ?? 'Expected function to throw')
      },
    },
  )

  const hasOnly = (node: SuiteNode): boolean =>
    node.only || node.tests.some((t) => t.only) || node.children.some(hasOnly)

  const runSuites = async (
    options: { file?: string; filter?: RegExp } = {},
  ): Promise<TestCaseResult[]> => {
    const file = options.file ?? ''
    const onlyMode = hasOnly(rootSuite)
    const results: TestCaseResult[] = []

    const execNode = async (
      node: SuiteNode,
      ancestors: string[],
      inheritedBefore: Hook[],
      inheritedAfter: Hook[],
      inheritedSkip: boolean,
      inheritedOnly: boolean,
    ) => {
      const suiteSkip = inheritedSkip || node.skip
      const suiteOnly = inheritedOnly || node.only
      const names = node.name ? [...ancestors, node.name] : ancestors
      const beforeEaches = [...inheritedBefore, ...node.beforeEach]
      const afterEaches = [...node.afterEach, ...inheritedAfter]

      if (!suiteSkip) {
        for (const hook of node.beforeAll) await hook()
      }

      for (const tc of node.tests) {
        const fullName = names.length ? names.join(' > ') + ' > ' + tc.name : tc.name
        if (options.filter && !options.filter.test(fullName)) continue
        const isSkipped = suiteSkip || tc.skip || tc.todo || (onlyMode && !suiteOnly && !tc.only)
        if (isSkipped || !tc.fn) {
          results.push({
            duration: 0,
            file,
            name: fullName,
            status: tc.todo ? 'pending' : 'skipped',
            suite: file || names[0] || 'default',
          })
          continue
        }
        const t0 = Date.now()
        expectedAssertions = null
        actualAssertions = 0
        softErrors = []
        let failedErr: unknown
        try {
          for (const h of beforeEaches) await h()
          await tc.fn()
          if (softErrors.length) throw softErrors[0]
          if (expectedAssertions !== null) {
            if (expectedAssertions === -1 && actualAssertions === 0)
              throw new Error('Expected at least one assertion to be called')
            if (expectedAssertions >= 0 && actualAssertions !== expectedAssertions)
              throw new Error(
                'Expected ' + expectedAssertions + ' assertions, got ' + actualAssertions,
              )
          }
          if (tc.fails) failedErr = new Error('Expected test to fail, but it passed')
        } catch (err) {
          if (!tc.fails) failedErr = err
        } finally {
          for (const h of afterEaches) {
            try {
              await h()
            } catch (err) {
              if (!failedErr) failedErr = err
            }
          }
        }
        results.push({
          duration: Date.now() - t0,
          file,
          ...(failedErr
            ? {
                message:
                  failedErr instanceof Error
                    ? (failedErr.stack ?? failedErr.message)
                    : String(failedErr),
              }
            : {}),
          name: fullName,
          status: failedErr ? 'failed' : 'passed',
          suite: file || names[0] || 'default',
        })
      }

      for (const child of node.children) {
        await execNode(child, names, beforeEaches, afterEaches, suiteSkip, suiteOnly)
      }

      if (!suiteSkip) {
        for (const hook of node.afterAll) await hook()
      }
    }

    try {
      await execNode(rootSuite, [], [], [], false, false)
    } finally {
      useRealTimers()
    }
    return results
  }

  const reset = () => {
    rootSuite = makeSuite('')
    currentSuite = rootSuite
    allMocks.clear()
    while (restorers.length) restorers.pop()!()
    viObj.unstubAllGlobals()
    useRealTimers()
  }

  return {
    afterAll,
    afterEach,
    assert: assertObj,
    beforeAll,
    beforeEach,
    describe,
    expect: expectFn,
    it,
    jest: viObj,
    reset,
    runSuites,
    suite: describe,
    test,
    timers: {
      clearInterval: timerClearInterval,
      clearTimeout: timerClearTimeout,
      setInterval: timerSetInterval,
      setTimeout: timerSetTimeout,
    },
    vi: viObj,
  }
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function formatJunitXml(suites: readonly TestSuiteResult[]): string {
  const totalTests = suites.reduce((s, x) => s + x.tests.length, 0)
  const totalFailures = suites.reduce(
    (s, x) => s + x.tests.filter((t) => t.status === 'failed').length,
    0,
  )
  const totalTime = (suites.reduce((s, x) => s + x.duration, 0) / 1000).toFixed(3)
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites tests="' +
      totalTests +
      '" failures="' +
      totalFailures +
      '" time="' +
      totalTime +
      '">',
  ]
  for (const suite of suites) {
    const fails = suite.tests.filter((t) => t.status === 'failed').length
    const skips = suite.tests.filter((t) => t.status === 'skipped' || t.status === 'pending').length
    lines.push(
      '  <testsuite name="' +
        escapeXml(suite.name) +
        '" tests="' +
        suite.tests.length +
        '" failures="' +
        fails +
        '" skipped="' +
        skips +
        '" time="' +
        (suite.duration / 1000).toFixed(3) +
        '">',
    )
    for (const tc of suite.tests) {
      const attrs =
        'classname="' +
        escapeXml(suite.name) +
        '" name="' +
        escapeXml(tc.name) +
        '" time="' +
        (tc.duration / 1000).toFixed(3) +
        '"'
      if (tc.status === 'passed') {
        lines.push('    <testcase ' + attrs + '/>')
      } else if (tc.status === 'skipped' || tc.status === 'pending') {
        lines.push('    <testcase ' + attrs + '><skipped/></testcase>')
      } else {
        const msg = tc.message ?? 'Test failed'
        const firstLine = msg.split('\n')[0] ?? msg
        lines.push(
          '    <testcase ' +
            attrs +
            '><failure message="' +
            escapeXml(firstLine) +
            '">' +
            escapeXml(msg) +
            '</failure></testcase>',
        )
      }
    }
    lines.push('  </testsuite>')
  }
  lines.push('</testsuites>')
  return lines.join('\n') + '\n'
}

export function formatCtrfJson(
  toolName: string,
  results: readonly TestCaseResult[],
  startedAt: number,
  endedAt: number,
): string {
  let passed = 0
  let failed = 0
  let skipped = 0
  let pending = 0
  for (const r of results) {
    if (r.status === 'passed') passed++
    else if (r.status === 'failed') failed++
    else if (r.status === 'pending') pending++
    else skipped++
  }
  return (
    JSON.stringify(
      {
        reportFormat: 'CTRF',
        results: {
          summary: {
            failed,
            other: 0,
            passed,
            pending,
            skipped,
            start: startedAt,
            stop: endedAt,
            tests: results.length,
          },
          tests: results.map((r) => ({
            duration: r.duration,
            ...(r.message ? { message: r.message } : {}),
            name: r.name,
            status: r.status,
          })),
          tool: { name: toolName },
        },
        specVersion: '1.0.0',
      },
      null,
      2,
    ) + '\n'
  )
}

export type ParsedRunnerArgs = {
  ctrfOutput?: string | undefined
  excludes: string[]
  filter?: RegExp | undefined
  junitOutput?: string | undefined
  passWithNoTests: boolean
  patterns: string[]
  reporters: string[]
  requires: string[]
  version: boolean
}

export function parseRunnerArgs(
  runner: 'jest' | 'mocha' | 'vitest',
  args: readonly string[],
): ParsedRunnerArgs {
  const out: ParsedRunnerArgs = {
    excludes: [],
    passWithNoTests: false,
    patterns: [],
    reporters: [],
    requires: [],
    version: false,
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--version' || a === '-v' || a === '-V') {
      out.version = true
      continue
    }
    if (runner === 'vitest' && a === 'run' && i === 0) continue
    if (a === '--passWithNoTests') {
      out.passWithNoTests = true
      continue
    }
    if (a === '-t' || a === '--testNamePattern' || a === '--grep' || a === '-g') {
      const pat = args[++i]
      if (pat) out.filter = new RegExp(pat)
      continue
    }
    if (a.startsWith('--testNamePattern=') || a.startsWith('--grep=')) {
      out.filter = new RegExp(a.slice(a.indexOf('=') + 1))
      continue
    }
    if (a === '--reporter' || a === '--reporters' || a === '-R') {
      const rep = args[++i]
      if (rep) out.reporters.push(rep)
      continue
    }
    if (a.startsWith('--reporter=') || a.startsWith('--reporters=')) {
      out.reporters.push(a.slice(a.indexOf('=') + 1))
      continue
    }
    if (a === '--outputFile' || a.startsWith('--outputFile=')) {
      const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i]
      if (val) out.junitOutput = val
      continue
    }
    if (a === '--exclude' || a.startsWith('--exclude=') || a === '--testPathIgnorePatterns') {
      const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i]
      if (val) out.excludes.push(val)
      continue
    }
    if (a === '-r' || a === '--require') {
      const req = args[++i]
      if (req) out.requires.push(req)
      continue
    }
    if (a === '--reporter-options' || a === '-O') {
      const opt = args[++i] ?? ''
      const m = opt.match(/mochaFile=([^,]+)/)
      if (m) out.junitOutput = m[1]
      const c = opt.match(/outputFile=([^,]+)/)
      if (c) out.ctrfOutput = c[1]
      continue
    }
    if (
      a === '--config' ||
      a === '-c' ||
      a === '--maxWorkers' ||
      a === '--testTimeout' ||
      a === '--timeout' ||
      a === '--environment' ||
      a === '--root' ||
      a === '--dir' ||
      a === '--project'
    ) {
      i++
      continue
    }
    if (a.startsWith('-')) continue
    out.patterns.push(a)
  }
  return out
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^$()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  return new RegExp('^' + escaped + '$')
}

export async function discoverTestFiles(
  fs: FileSystem.FileSystem,
  cwd: string,
  patterns: readonly string[],
  excludes: readonly string[],
): Promise<string[]> {
  const found: string[] = []
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.vite'])
  const excludeRes = excludes.map((ex) => {
    try {
      return globToRegex(ex.replace(/^\.\//, ''))
    } catch {
      return new RegExp(ex)
    }
  })

  const walk = async (dir: string) => {
    const names = await fs.list(dir).catch(() => [] as string[])
    for (const name of names) {
      const full = dir === '/' ? '/' + name : dir + '/' + name
      const st = await fs.stat(full).catch(() => null)
      if (!st) continue
      if (st.kind === 'directory') {
        if (!skipDirs.has(name)) await walk(full)
        continue
      }
      if (st.kind !== 'file') continue
      const rel = full.startsWith(cwd + '/') ? full.slice(cwd.length + 1) : full.replace(/^\//, '')
      if (excludeRes.some((re) => re.test(rel))) continue
      if (patterns.length > 0) {
        const matched = patterns.some((pat) => {
          const normP = pat.replace(/^\.\//, '').replace(/\/$/, '')
          if (rel === normP || full === normP || rel.startsWith(normP + '/')) {
            return (
              /\.(?:test|spec|t)\.(?:[mc]?[jt]sx?)$/.test(name) || rel === normP || full === normP
            )
          }
          if (normP.includes('*')) return globToRegex(normP).test(rel)
          return rel.includes(normP) && /\.(?:test|spec)\.(?:[mc]?[jt]sx?)$/.test(name)
        })
        if (matched) found.push(full)
      } else if (
        /\.(?:test|spec)\.(?:[mc]?[jt]sx?)$/.test(name) ||
        /(?:^|\/)(?:__tests__|tests?)\/[^/]+\.(?:[mc]?[jt]sx?)$/.test(rel)
      ) {
        if (!/\.d\.ts$|\.test-d\.ts$/.test(name)) found.push(full)
      }
    }
  }

  for (const pat of patterns) {
    const abs = pat.startsWith('/') ? pat : cwd.replace(/\/+$/, '') + '/' + pat.replace(/^\.\//, '')
    const st = await fs.stat(abs).catch(() => null)
    if (st?.kind === 'file' && !found.includes(abs)) found.push(abs)
    else if (st?.kind === 'directory') await walk(abs)
  }
  if (found.length === 0) await walk(cwd)
  return [...new Set(found)].sort()
}

export type RunnerDeps = {
  runTestFile: (
    ctx: Command.Context,
    file: string,
    requires: readonly string[],
    api: TestApi,
  ) => Promise<void>
}

export function commands(deps: RunnerDeps): Record<string, Command.Handler> {
  const makeHandler =
    (runner: 'jest' | 'mocha' | 'vitest'): Command.Handler =>
    async (ctx) => {
      const parsed = parseRunnerArgs(runner, ctx.args)
      if (parsed.version) {
        ctx.stdout.write(
          runner === 'vitest' ? '3.0.0\n' : runner === 'jest' ? '29.7.0\n' : '11.0.0\n',
        )
        return 0
      }
      const files = await discoverTestFiles(ctx.fs, ctx.cwd, parsed.patterns, parsed.excludes)
      if (files.length === 0) {
        if (parsed.passWithNoTests) {
          ctx.stdout.write('No test files found, exiting with code 0\n')
          return 0
        }
        ctx.stderr.write(runner + ': no test files found\n')
        return 1
      }
      const startedAt = Date.now()
      const suites: TestSuiteResult[] = []
      const allResults: TestCaseResult[] = []
      let totalFailed = 0
      let totalPassed = 0
      let totalSkipped = 0

      let preloaded = false
      for (const file of files) {
        const rel = file.startsWith(ctx.cwd + '/') ? file.slice(ctx.cwd.length + 1) : file
        const api = createTestApi()
        const t0 = Date.now()
        let fileResults: TestCaseResult[] = []
        try {
          await deps.runTestFile(ctx, file, preloaded ? [] : parsed.requires, api)
          preloaded = true
          fileResults = await api.runSuites({ file: rel, filter: parsed.filter })
        } catch (err) {
          fileResults = [
            {
              duration: Date.now() - t0,
              file: rel,
              message: err instanceof Error ? (err.stack ?? err.message) : String(err),
              name: rel,
              status: 'failed',
              suite: rel,
            },
          ]
        } finally {
          api.reset()
        }
        const dur = Date.now() - t0
        suites.push({ duration: dur, file: rel, name: rel, tests: fileResults })
        for (const r of fileResults) {
          allResults.push(r)
          if (r.status === 'passed') totalPassed++
          else if (r.status === 'failed') {
            totalFailed++
            ctx.stderr.write('FAIL ' + rel + ' > ' + r.name + '\n' + (r.message ?? '') + '\n')
          } else totalSkipped++
        }
      }

      const endedAt = Date.now()
      ctx.stdout.write(
        'Test Files: ' +
          files.length +
          ' | Tests: ' +
          totalPassed +
          ' passed, ' +
          totalFailed +
          ' failed, ' +
          totalSkipped +
          ' skipped\n',
      )

      const writeFile = async (rawPath: string, content: string) => {
        const abs = rawPath.startsWith('/') ? rawPath : ctx.cwd.replace(/\/+$/, '') + '/' + rawPath
        const parts = abs.split('/').filter(Boolean)
        let cur = ''
        for (let i = 0; i < parts.length - 1; i++) {
          cur += '/' + parts[i]!
          await ctx.fs.mkdir(cur).catch(() => {})
        }
        await ctx.fs.write(abs, encode(content))
      }

      if (parsed.junitOutput) {
        await writeFile(parsed.junitOutput, formatJunitXml(suites))
      }
      const wantsCtrf =
        Boolean(parsed.ctrfOutput) || parsed.reporters.some((r) => r.includes('ctrf'))
      if (wantsCtrf) {
        const outDir = ctx.env['CTRF_OUTPUT_DIR'] ?? ctx.cwd + '/ctrf'
        const outFile = parsed.ctrfOutput ?? outDir.replace(/\/+$/, '') + '/ctrf-report.json'
        await writeFile(outFile, formatCtrfJson(runner, allResults, startedAt, endedAt))
      }
      void decode
      return totalFailed > 0 ? 1 : 0
    }

  return {
    jest: makeHandler('jest'),
    mocha: makeHandler('mocha'),
    vitest: makeHandler('vitest'),
  }
}
