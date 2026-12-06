import type * as Lease from './Lease.ts'
import * as RemoteSql from './RemoteSql.ts'

const blake3BlockBytes = 64

const blake3ChunkBytes = 1024

const blake3ChunkEnd = 2

const blake3ChunkStart = 1

const blake3Iv = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const

const blake3Parent = 4

const blake3Permutation = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8] as const

const blake3Root = 8

const blake3Rounds = 7

const encoder = new TextEncoder()

function blake3(bytes: Uint8Array): Uint32Array {
  if (bytes.length <= blake3ChunkBytes) return hashChunk(bytes, 0, bytes.length, 0n, true)

  const iv = new Uint32Array(blake3Iv)
  const stack: Uint32Array[] = []
  let counter = 0n
  let offset = 0
  while (bytes.length - offset > blake3ChunkBytes) {
    let cv = hashChunk(bytes, offset, blake3ChunkBytes, counter, false)
    let totalChunks = counter + 1n
    while ((totalChunks & 1n) === 0n) {
      const left = stack.pop()
      if (left === undefined) break
      cv = compress(iv, parentBlock(left, cv), 0n, blake3BlockBytes, blake3Parent)
      totalChunks >>= 1n
    }
    stack.push(cv)
    offset += blake3ChunkBytes
    counter++
  }

  let cv = hashChunk(bytes, offset, bytes.length - offset, counter, false)
  while (stack.length > 1) {
    const left = stack.pop()
    if (left === undefined) break
    cv = compress(iv, parentBlock(left, cv), 0n, blake3BlockBytes, blake3Parent)
  }

  const left = stack.pop()
  if (left === undefined) return cv
  return compress(iv, parentBlock(left, cv), 0n, blake3BlockBytes, blake3Parent | blake3Root)
}

function blockWords(bytes: Uint8Array, offset: number, length: number): Uint32Array {
  const words = new Uint32Array(16)
  for (let index = 0; index < length; index++) {
    const byte = bytes[offset + index] ?? 0
    const wordIndex = index >>> 2
    words[wordIndex] = ((words[wordIndex] ?? 0) | (byte << ((index & 3) * 8))) >>> 0
  }
  return words
}

function compress(
  chainingValue: Uint32Array,
  block: Uint32Array,
  counter: bigint,
  blockLen: number,
  flags: number,
): Uint32Array {
  const state = new Uint32Array([
    chainingValue[0] ?? 0,
    chainingValue[1] ?? 0,
    chainingValue[2] ?? 0,
    chainingValue[3] ?? 0,
    chainingValue[4] ?? 0,
    chainingValue[5] ?? 0,
    chainingValue[6] ?? 0,
    chainingValue[7] ?? 0,
    blake3Iv[0],
    blake3Iv[1],
    blake3Iv[2],
    blake3Iv[3],
    Number(counter & 0xffffffffn),
    Number((counter >> 32n) & 0xffffffffn),
    blockLen,
    flags,
  ])
  let words = block.slice()
  for (let round = 0; round < blake3Rounds; round++) {
    mix(state, 0, 4, 8, 12, words[0] ?? 0, words[1] ?? 0)
    mix(state, 1, 5, 9, 13, words[2] ?? 0, words[3] ?? 0)
    mix(state, 2, 6, 10, 14, words[4] ?? 0, words[5] ?? 0)
    mix(state, 3, 7, 11, 15, words[6] ?? 0, words[7] ?? 0)
    mix(state, 0, 5, 10, 15, words[8] ?? 0, words[9] ?? 0)
    mix(state, 1, 6, 11, 12, words[10] ?? 0, words[11] ?? 0)
    mix(state, 2, 7, 8, 13, words[12] ?? 0, words[13] ?? 0)
    mix(state, 3, 4, 9, 14, words[14] ?? 0, words[15] ?? 0)
    if (round + 1 < blake3Rounds) {
      const next = new Uint32Array(16)
      for (let index = 0; index < 16; index++)
        next[index] = words[blake3Permutation[index] ?? 0] ?? 0
      words = next
    }
  }

  const output = new Uint32Array(8)
  for (let index = 0; index < 8; index++)
    output[index] = ((state[index] ?? 0) ^ (state[index + 8] ?? 0)) >>> 0
  return output
}

function hashChunk(
  bytes: Uint8Array,
  offset: number,
  length: number,
  counter: bigint,
  isRoot: boolean,
): Uint32Array {
  let cv: Uint32Array = new Uint32Array(blake3Iv)
  if (length === 0) {
    return compress(
      cv,
      new Uint32Array(16),
      counter,
      0,
      blake3ChunkStart | blake3ChunkEnd | (isRoot ? blake3Root : 0),
    )
  }

  let position = 0
  let blocks = 0
  while (length - position > blake3BlockBytes) {
    cv = compress(
      cv,
      blockWords(bytes, offset + position, blake3BlockBytes),
      counter,
      blake3BlockBytes,
      blocks === 0 ? blake3ChunkStart : 0,
    )
    position += blake3BlockBytes
    blocks++
  }

  const remaining = length - position
  const flags = (blocks === 0 ? blake3ChunkStart : 0) | blake3ChunkEnd | (isRoot ? blake3Root : 0)
  return compress(cv, blockWords(bytes, offset + position, remaining), counter, remaining, flags)
}

function mix(
  state: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
  x: number,
  y: number,
): void {
  let sa = state[a] ?? 0
  let sb = state[b] ?? 0
  let sc = state[c] ?? 0
  let sd = state[d] ?? 0
  sa = (sa + sb + x) >>> 0
  sd = rotr(sd ^ sa, 16)
  sc = (sc + sd) >>> 0
  sb = rotr(sb ^ sc, 12)
  sa = (sa + sb + y) >>> 0
  sd = rotr(sd ^ sa, 8)
  sc = (sc + sd) >>> 0
  sb = rotr(sb ^ sc, 7)
  state[a] = sa
  state[b] = sb
  state[c] = sc
  state[d] = sd
}

function parentBlock(left: Uint32Array, right: Uint32Array): Uint32Array {
  const words = new Uint32Array(16)
  words.set(left, 0)
  words.set(right, 8)
  return words
}

function rotr(value: number, shift: number): number {
  return ((value >>> shift) | (value << (32 - shift))) >>> 0
}

export type Leased = Extract<Lease.Begun, { kind: 'leased' }>

export type Status =
  | 'already_migrated'
  | 'migrated'
  | 'not_needed'
  | 'split_brain_preserved'
  | 'unfinished_drained_and_migrated'

export type Stub = RemoteSql.Stub & {
  begin(request: Lease.BeginRequest): Promise<Lease.Begun>
  clearPartialGates(request: { epoch: number }): Promise<Lease.Stale | { kind: 'cleared' }>
  setMigrating(request: {
    active: boolean
    epoch: number
  }): Promise<Lease.Stale | { kind: 'updated' }>
}

export class BusyError extends Error {
  readonly scope: string

  override name = 'SessionMigration.BusyError'

  constructor(options: BusyError.Options) {
    super(`session scope ${options.scope} is busy; migration cannot take a lease`)
    this.scope = options.scope
  }
}

export declare namespace BusyError {
  type Options = { scope: string }
}

export async function finishLegacy(options: finishLegacy.Options): Promise<void> {
  const updated = await options.stub.setMigrating({ active: false, epoch: options.epoch })
  if (updated.kind === 'stale')
    throw new RemoteSql.StaleLeaseError({ current: updated.epoch, epoch: options.epoch })
}

export declare namespace finishLegacy {
  type Options = {
    epoch: number
    stub: Pick<Stub, 'setMigrating'>
  }
}

export async function prepareLegacy(
  options: prepareLegacy.Options,
): Promise<prepareLegacy.ReturnType> {
  const { begun, stub } = options
  if (!begun.has_legacy_log || begun.migrated) return { mode: 'gate', repairedSplitBrain: false }

  if (begun.marked && !begun.migrating) return { mode: 'remerge', repairedSplitBrain: false }

  if (begun.has_gates && !begun.migrating) return { mode: 'split_brain', repairedSplitBrain: true }

  if (begun.migrating) {
    const cleared = await stub.clearPartialGates({ epoch: begun.epoch })
    if (cleared.kind === 'stale')
      throw new RemoteSql.StaleLeaseError({ current: cleared.epoch, epoch: begun.epoch })
  }

  const updated = await stub.setMigrating({ active: true, epoch: begun.epoch })
  if (updated.kind === 'stale')
    throw new RemoteSql.StaleLeaseError({ current: updated.epoch, epoch: begun.epoch })

  return { mode: 'migrate', repairedSplitBrain: false }
}

export declare namespace prepareLegacy {
  type Mode = 'gate' | 'migrate' | 'remerge' | 'split_brain'

  type Options = {
    begun: Leased
    stub: Pick<Stub, 'clearPartialGates' | 'setMigrating'>
  }

  type ReturnType = {
    mode: Mode
    repairedSplitBrain: boolean
  }
}

export function sessionKeyHash(sessionId: string): bigint {
  const words = blake3(encoder.encode(sessionId))
  return (BigInt(words[1] ?? 0) << 32n) | BigInt(words[0] ?? 0)
}
