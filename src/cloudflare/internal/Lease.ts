import type * as Metadata from './Metadata.ts'

export const epochKey = 'runner_epoch'

export function current(metadata: Metadata.Metadata): number {
  return Number(metadata.get(epochKey) ?? '0')
}

export function take(metadata: Metadata.Metadata): number {
  const epoch = current(metadata) + 1
  metadata.set(epochKey, String(epoch))
  return epoch
}
