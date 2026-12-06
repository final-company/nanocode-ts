import type * as Contracts from '../../Contracts.ts'
import * as Published from '../../internal/Published.ts'

function skipped(entry: Contracts.LoggedEvent): boolean {
  const type = Published.agentType(entry)
  return type !== undefined && type !== 'model.call.completed'
}

export type RecordedCodexCall = {
  duration_ns?: number | undefined
  model?: string | undefined
  response_id?: string | undefined
  status?: string | undefined
  time_to_first_event_ns?: number | undefined
  usage?: Record<string, unknown> | undefined
}

function parseEventObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined
}

function hasNonZeroUsage(usage: unknown): usage is Record<string, unknown> {
  if (!usage || typeof usage !== 'object') return false
  const record = usage as Record<string, unknown>
  for (const value of Object.values(record)) {
    if (typeof value === 'number' && value > 0) return true
    if (value && typeof value === 'object' && hasNonZeroUsage(value)) return true
  }
  return false
}

function parseCodexCallsMap(raw: string | undefined): Record<string, RecordedCodexCall[]> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, RecordedCodexCall[]>
  } catch {
    return {}
  }
}

export function isReplayedModelCall(payload: Record<string, unknown>): boolean {
  const timing = payload.timing
  return Boolean(
    timing && typeof timing === 'object' && (timing as Record<string, unknown>).replayed === true,
  )
}

export function captureCodexCalls(
  ref: { descriptor: { provider?: string | undefined }; metadata: Record<string, string> },
  events: readonly Contracts.LoggedEvent[],
): string | undefined {
  if (ref.descriptor.provider !== 'codex') return undefined
  let map: Record<string, RecordedCodexCall[]> | undefined
  let changed = false
  for (const entry of events) {
    if (skipped(entry)) continue
    const outer = parseEventObject(entry.event)
    if (!outer) continue
    const inner =
      outer.source === 'agent' && outer.event && typeof outer.event === 'object'
        ? (outer.event as Record<string, unknown>)
        : outer
    if (inner.type !== 'model.call.completed') continue
    const payload =
      inner.payload && typeof inner.payload === 'object'
        ? (inner.payload as Record<string, unknown>)
        : undefined
    if (!payload || isReplayedModelCall(payload)) continue
    const usage = hasNonZeroUsage(payload.usage) ? payload.usage : undefined
    const model =
      typeof payload.model === 'string' && payload.model.length > 0 ? payload.model : undefined
    const status =
      typeof payload.status === 'string' && payload.status.length > 0 ? payload.status : undefined
    if (!usage && !model && !status) continue
    const requestId = entry.request_id || ''
    if (!requestId) continue
    map ??= parseCodexCallsMap(ref.metadata.codex_calls)
    const list = map[requestId] ?? []
    const response_id =
      typeof payload.response_id === 'string' && payload.response_id.length > 0
        ? payload.response_id
        : undefined
    if (response_id !== undefined && list.some((item) => item.response_id === response_id)) continue
    const duration_ns = typeof payload.duration_ns === 'number' ? payload.duration_ns : undefined
    const time_to_first_event_ns =
      typeof payload.time_to_first_event_ns === 'number'
        ? payload.time_to_first_event_ns
        : undefined
    list.push({
      ...(duration_ns === undefined ? {} : { duration_ns }),
      ...(model === undefined ? {} : { model }),
      ...(response_id === undefined ? {} : { response_id }),
      ...(status === undefined ? {} : { status }),
      ...(time_to_first_event_ns === undefined ? {} : { time_to_first_event_ns }),
      ...(usage === undefined ? {} : { usage }),
    })
    map[requestId] = list
    changed = true
  }
  if (!changed || !map) return undefined
  const serialized = JSON.stringify(map)
  if (ref.metadata.codex_calls === serialized) return undefined
  ref.metadata.codex_calls = serialized
  return serialized
}

export function hasZeroUsageModelCall(events: readonly Contracts.LoggedEvent[]): boolean {
  for (const entry of events) {
    if (skipped(entry)) continue
    const outer = parseEventObject(entry.event)
    if (!outer) continue
    const inner =
      outer.source === 'agent' && outer.event && typeof outer.event === 'object'
        ? (outer.event as Record<string, unknown>)
        : outer
    if (inner.type !== 'model.call.completed') continue
    const payload =
      inner.payload && typeof inner.payload === 'object'
        ? (inner.payload as Record<string, unknown>)
        : undefined
    if (!payload || isReplayedModelCall(payload)) continue
    if (!hasNonZeroUsage(payload.usage)) return true
  }
  return false
}

export function enrichCodexCalls(
  events: readonly Contracts.LoggedEvent[],
  codexCallsJson: string | undefined,
  seenByRequest: Map<string, number> = new Map(),
): Contracts.LoggedEvent[] {
  if (!codexCallsJson || events.length === 0) return [...events]
  const map = parseCodexCallsMap(codexCallsJson)
  if (Object.keys(map).length === 0) return [...events]
  return events.map((entry) => {
    const wasString = typeof entry.event === 'string'
    const outer = parseEventObject(entry.event)
    if (!outer) return entry
    const isWrapped =
      outer.source === 'agent' && outer.event !== null && typeof outer.event === 'object'
    const inner = isWrapped ? (outer.event as Record<string, unknown>) : outer
    if (inner.type !== 'model.call.completed') return entry
    const payload =
      inner.payload && typeof inner.payload === 'object'
        ? (inner.payload as Record<string, unknown>)
        : undefined
    if (!payload || isReplayedModelCall(payload)) return entry
    const requestId = entry.request_id ?? ''
    if (!requestId) return entry
    const list = map[requestId]
    if (!list || list.length === 0) return entry
    const index = seenByRequest.get(requestId) ?? 0
    seenByRequest.set(requestId, index + 1)
    const responseId =
      typeof payload.response_id === 'string' && payload.response_id.length > 0
        ? payload.response_id
        : undefined
    const recorded =
      (responseId !== undefined
        ? list.find((candidate: RecordedCodexCall) => candidate.response_id === responseId)
        : undefined) ??
      list[index] ??
      (typeof payload.duration_ns === 'number'
        ? list.find((candidate: RecordedCodexCall) => candidate.duration_ns === payload.duration_ns)
        : undefined)
    if (!recorded) return entry
    let changed = false
    const nextPayload: Record<string, unknown> = { ...payload }
    if (!hasNonZeroUsage(nextPayload.usage) && recorded.usage) {
      nextPayload.usage = recorded.usage
      changed = true
    }
    if (
      (typeof nextPayload.model !== 'string' || nextPayload.model.length === 0) &&
      recorded.model
    ) {
      nextPayload.model = recorded.model
      changed = true
    }
    if (
      (typeof nextPayload.status !== 'string' || nextPayload.status.length === 0) &&
      recorded.status
    ) {
      nextPayload.status = recorded.status
      changed = true
    }
    if (!changed) return entry
    const nextInner = { ...inner, payload: nextPayload }
    const nextOuter = isWrapped ? { ...outer, event: nextInner } : nextInner
    return { ...entry, event: wasString ? JSON.stringify(nextOuter) : nextOuter }
  })
}
