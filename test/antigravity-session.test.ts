import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Contracts } from 'nanocode-ts'
import { AgentRuntime } from 'nanocode-ts'
import { Sql } from 'nanocode-ts/node'

const module = await WebAssembly.compile(
  readFileSync(new URL(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm'))),
)

const workspace: Contracts.WorkspaceHost = {
  read: async () => null,
  remove: async () => {},
  run: async () => ({ exit_code: 0, stderr: '', stdout: '', truncated: false }),
  write: async () => {},
}

function reply(): Response {
  const chunk = {
    candidates: [{ content: { parts: [{ text: 'ok' }], role: 'model' }, finishReason: 'STOP' }],
    modelVersion: 'gemini-4-neon',
    usageMetadata: { candidatesTokenCount: 1, promptTokenCount: 1, totalTokenCount: 2 },
  }
  return new Response('data: ' + JSON.stringify(chunk) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('an antigravity session opens without a workspace', async () => {
  const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
  const runtime = await AgentRuntime.instantiate(module, host, { published() {} })
  try {
    await runtime.open(
      {
        endpoint: 'https://generativelanguage.googleapis.com',
        provider: 'antigravity',
        scope: 's',
        session_id: crypto.randomUUID(),
        subscription: false,
      },
      {},
    )
  } finally {
    await runtime.dispose()
    host.close()
  }
})

test('an antigravity session with a workspace sends the antigravity host tools', async () => {
  const host = Object.assign(Sql.open(':memory:'), { sole_writer: true })
  const runtime = await AgentRuntime.instantiate(module, host, { published() {} })
  const bodies: string[] = []
  try {
    await runtime.open(
      {
        code_mode: false,
        endpoint: 'https://generativelanguage.googleapis.com',
        hands: false,
        provider: 'antigravity',
        scope: 's',
        session_id: crypto.randomUUID(),
        subscription: false,
        tools: [],
        workspace: '/workspace',
      },
      {
        dispatch: async (request) => {
          bodies.push(await new Response(request.body).text())
          return reply()
        },
        workspace,
      },
    )
    await runtime.submit('s', { metadata: {}, prompt: 'go', request_id: 't0' })
    for (;;) {
      const next = (await runtime.pending('s'))[0]
      if (!next) break
      await runtime.drive(next.report.request_id)
    }
    const report = (await runtime.turn('s', 't0'))?.report
    assert.equal(report?.status, 'completed', JSON.stringify(report))
  } finally {
    await runtime.dispose()
    host.close()
  }

  const body = bodies[0]
  assert.ok(body !== undefined, 'the turn sent no model request')
  for (const name of ['edit_file', 'manage_task', 'read_file', 'run_command', 'write_file'])
    assert.ok(body.includes('"' + name + '"'), name + ' is missing from the model request: ' + body)
})
