import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type * as Contracts from '../src/Contracts.ts'
import * as CodexCalls from '../src/cloudflare/internal/CodexCalls.ts'

function modelCallEvent(options: {
  call_index?: number
  duration_ns?: number
  model?: string
  replayed?: boolean
  request_id?: string
  response_id?: string
  seq: number
  status?: string
  time_to_first_event_ns?: number
  usage?: Record<string, unknown>
}): Contracts.LoggedEvent {
  return {
    created_at: 1_700_000_000_000 + options.seq,
    event: {
      event: {
        payload: {
          ...(options.call_index === undefined ? {} : { call_index: options.call_index }),
          ...(options.duration_ns === undefined ? {} : { duration_ns: options.duration_ns }),
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(options.response_id === undefined ? {} : { response_id: options.response_id }),
          ...(options.status === undefined ? {} : { status: options.status }),
          ...(options.time_to_first_event_ns === undefined
            ? {}
            : { time_to_first_event_ns: options.time_to_first_event_ns }),
          ...(options.replayed ? { timing: { replayed: true } } : { timing: { replayed: false } }),
          ...(options.usage === undefined ? {} : { usage: options.usage }),
        },
        type: 'model.call.completed',
      },
      source: 'agent',
    },
    request_id: options.request_id ?? 'req-1',
    seq: options.seq,
  }
}

const sampleUsage = {
  cached_input_tokens: 40,
  input_tokens: 100,
  output_tokens: 7,
  reasoning_output_tokens: 3,
}

describe('cloudflare codex call capture and enrichment', () => {
  test('captures distinct consecutive calls with identical timing and usage', () => {
    const ref = { descriptor: { provider: 'codex' }, metadata: {} as Record<string, string> }

    for (let i = 1; i <= 5; i++) {
      const saved = CodexCalls.captureCodexCalls(ref, [
        modelCallEvent({
          call_index: i - 1,
          duration_ns: i >= 4 ? 0 : i * 1_000_000,
          model: 'gpt-right',
          response_id: 'resp_' + i,
          seq: i,
          status: 'completed',
          time_to_first_event_ns: i >= 4 ? 0 : i * 500_000,
          usage: sampleUsage,
        }),
      ])
      assert.ok(saved, 'call ' + i + ' should be captured')
    }

    const coldEvents = [10, 13, 19, 22, 25].map((callIndex, i) =>
      modelCallEvent({
        call_index: callIndex,
        duration_ns: 0,
        seq: 100 + i,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    )

    const enriched = CodexCalls.enrichCodexCalls(coldEvents, ref.metadata.codex_calls)
    assert.equal(enriched.length, 5)
    let input = 0
    let output = 0
    let cached = 0
    for (const logged of enriched) {
      const payload = (
        logged.event as { event: { payload: { model?: string; usage?: Record<string, number> } } }
      ).event.payload
      assert.equal(payload.model, 'gpt-right')
      input += payload.usage?.input_tokens ?? 0
      output += payload.usage?.output_tokens ?? 0
      cached += payload.usage?.cached_input_tokens ?? 0
    }
    assert.deepEqual([enriched.length, input, output, cached], [5, 500, 35, 200])
  })

  test('captures consecutive calls without response_id even with identical timing and usage', () => {
    const ref = { descriptor: { provider: 'codex' }, metadata: {} as Record<string, string> }
    CodexCalls.captureCodexCalls(ref, [
      modelCallEvent({
        duration_ns: 0,
        model: 'gpt-right',
        seq: 1,
        status: 'completed',
        time_to_first_event_ns: 0,
        usage: sampleUsage,
      }),
      modelCallEvent({
        duration_ns: 0,
        model: 'gpt-right',
        seq: 2,
        status: 'completed',
        time_to_first_event_ns: 0,
        usage: sampleUsage,
      }),
    ])
    const parsed = JSON.parse(ref.metadata.codex_calls!) as Record<string, unknown[]>
    assert.equal(parsed['req-1']?.length, 2)
  })

  test('deduplicates repeated response_id and skips replayed calls', () => {
    const ref = { descriptor: { provider: 'codex' }, metadata: {} as Record<string, string> }
    CodexCalls.captureCodexCalls(ref, [
      modelCallEvent({
        duration_ns: 1_000,
        model: 'gpt-right',
        response_id: 'resp_1',
        seq: 1,
        status: 'completed',
        usage: sampleUsage,
      }),
      modelCallEvent({
        duration_ns: 1_000,
        model: 'gpt-right',
        response_id: 'resp_1',
        seq: 2,
        status: 'completed',
        usage: sampleUsage,
      }),
      modelCallEvent({
        duration_ns: 2_000,
        model: 'gpt-right',
        replayed: true,
        response_id: 'resp_2',
        seq: 3,
        status: 'completed',
        usage: sampleUsage,
      }),
    ])
    const parsed = JSON.parse(ref.metadata.codex_calls!) as Record<string, unknown[]>
    assert.equal(parsed['req-1']?.length, 1)
  })
})
