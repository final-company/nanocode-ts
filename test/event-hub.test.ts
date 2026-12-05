import * as Assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type * as Contracts from '../src/Contracts.ts'
import * as EventHub from '../src/EventHub.ts'

function makeEvent(
  seq: number,
  event: Record<string, unknown>,
  requestId = 'req-1',
): Contracts.LoggedEvent {
  return {
    at: 1_700_000_000_000 + seq,
    event,
    request_id: requestId,
    seq,
  }
}

describe('EventHub', () => {
  test('preserves non-contiguous monotonic gate-log sequences and serves recent(0) until trimmed', () => {
    const hub = EventHub.create(
      () => 10,
      () => 10_000,
    )
    const events = [
      makeEvent(48, { type: 'start' }),
      makeEvent(49, { type: 'delta' }),
      makeEvent(60, { type: 'tool' }),
      makeEvent(87, { type: 'result' }),
    ]
    hub.publish(events.slice(0, 2), [50, 50])
    hub.publish(events.slice(2), [50, 50])

    const all = hub.recent(0)
    Assert.ok(all, 'recent(0) must return buffered events before tail trims')
    Assert.deepEqual(
      all.events.map((event) => event.seq),
      [48, 49, 60, 87],
    )
    Assert.equal(all.next_cursor, 87)

    const after49 = hub.recent(49)
    Assert.ok(after49)
    Assert.deepEqual(
      after49.events.map((event) => event.seq),
      [60, 87],
    )
    Assert.equal(after49.next_cursor, 87)
  })

  test('returns undefined from recent(0) once older events have been trimmed', () => {
    const hub = EventHub.create(
      () => 2,
      () => 10_000,
    )
    hub.publish(
      [makeEvent(10, { type: 'a' }), makeEvent(20, { type: 'b' }), makeEvent(30, { type: 'c' })],
      [20, 20, 20],
    )

    Assert.equal(hub.recent(0), undefined)
    Assert.equal(hub.recent(10), undefined)
    const tail = hub.recent(19)
    Assert.ok(tail)
    Assert.deepEqual(
      tail.events.map((event) => event.seq),
      [20, 30],
    )
  })

  test('SSE stream backed by recent() delivers terminal result event promptly without hanging', async () => {
    const hub = EventHub.create(
      () => 32,
      () => 65_536,
    )
    const response = hub.stream(
      0,
      5_000,
      async (cursor) =>
        hub.recent(cursor, 'req-sse') ?? { events: [], has_more: false, next_cursor: cursor },
      (event) => (event.event as { type?: string }).type === 'result',
      { requestId: 'req-sse' },
    )

    setTimeout(() => {
      hub.publish(
        [
          makeEvent(48, { source: 'agent', event: { type: 'assistant.message' } }, 'req-sse'),
          makeEvent(87, { type: 'result', status: 'completed' }, 'req-sse'),
        ],
        [80, 80],
      )
    }, 10)

    const started = Date.now()
    const body = await response.text()
    const elapsed = Date.now() - started
    Assert.ok(
      elapsed < 2_000,
      'SSE stream should close immediately on result, took ' + elapsed + 'ms',
    )
    Assert.match(body, /"seq":87/)
    Assert.match(body, /"type":"result"/)
  })
})
