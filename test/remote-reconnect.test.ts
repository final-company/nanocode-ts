import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Contracts from '../src/Contracts.ts'
import * as Remote from '../src/Remote.ts'

function mockSocket(options: { failSend?: boolean } = {}) {
  const sent: string[] = []
  let closed = false
  const socket: Contracts.MessageSocket = {
    addEventListener() {},
    close() {
      closed = true
    },
    send(data: string) {
      if (options.failSend) throw new Error('WebSocket is not open')
      sent.push(data)
    },
  }
  return { closed: () => closed, sent, socket }
}

test('remote_send parks and queues frames when send throws on a dead resumable socket, then flushes on rebind', async () => {
  const dead = mockSocket({ failSend: true })
  const catalog = JSON.stringify({ name: 'slot', runtime_id: 'rt-1', tools: [] })
  const executor = Remote.restore(dead.socket, {
    catalog,
    policy: { max_frame_bytes: 65536, resumes: true, timeout_ms: 5000 },
  })

  try {
    const frame = JSON.stringify({ id: 1, op: 'exec', type: 'request' })
    const result = await executor.execute({ frames: [frame], op: 'remote_send' }, 1)
    assert.equal(result, null)
    assert.equal(executor.parked, true)
    assert.equal(executor.failure, undefined)

    const fresh = mockSocket()
    assert.equal(executor.rebind(fresh.socket, catalog), true)
    assert.equal(executor.parked, false)
    assert.deepEqual(fresh.sent, [frame])
  } finally {
    await executor.dispose()
  }
})

test('remote_send marks failure and throws RemoteRefusalError when send throws on a non-resumable socket', async () => {
  const dead = mockSocket({ failSend: true })
  const catalog = JSON.stringify({ name: 'slot', runtime_id: 'rt-2', tools: [] })
  const executor = Remote.restore(dead.socket, {
    catalog,
    policy: { max_frame_bytes: 65536, resumes: false, timeout_ms: 5000 },
  })

  await assert.rejects(
    () => executor.execute({ frames: ['{"id":1}'], op: 'remote_send' }, 1),
    (error: unknown) =>
      error instanceof Contracts.RemoteRefusalError &&
      error.message.includes('WebSocket is not open'),
  )
  assert.equal(executor.failure, 'WebSocket is not open')
  assert.equal(dead.closed(), true)
})
