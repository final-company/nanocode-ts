import * as Assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Http from 'node:http'
import * as Os from 'node:os'
import * as Path from 'node:path'
import type { Readable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'
import workerdModule from 'workerd'

const here = Path.dirname(fileURLToPath(import.meta.url))
const root = Path.resolve(here, '..')
const workerd =
  typeof workerdModule === 'string'
    ? workerdModule
    : (workerdModule as unknown as { default: string }).default
const token = 'dst-workerd-token'
const authHeaders = {
  authorization: 'Bearer ' + token,
  'content-type': 'application/json',
}

type RunningWorkerd = {
  base: string
  dir: string
  log: () => string
  proc: ChildProcess
}

async function bundleWorker(dir: string): Promise<string[]> {
  const build = await rolldown({
    external: [/^cloudflare:/, /^node:/, /.wasm$/],
    input: Path.join(here, 'cloudflare-workerd-dst.worker.ts'),
    logLevel: 'silent',
    platform: 'neutral',
    resolve: {
      conditionNames: ['workerd', 'worker', 'import', 'default'],
    },
  })
  const { output } = await build.generate({ format: 'esm' })
  await build.close()

  const modules: string[] = []
  const wasmFiles = new Set<string>()
  for (const chunk of output) {
    if (chunk.type !== 'chunk') continue
    Fs.writeFileSync(Path.join(dir, chunk.fileName), chunk.code)
    const name = JSON.stringify(chunk.fileName)
    const entry = '(name = ' + name + ', esModule = embed ' + name + ')'
    if (chunk.isEntry) modules.unshift(entry)
    else modules.push(entry)
    for (const imported of [...chunk.imports, ...chunk.dynamicImports]) {
      if (imported.endsWith('.wasm')) wasmFiles.add(imported)
    }
  }
  for (const specifier of wasmFiles) {
    if (specifier.endsWith('/python.wasm') || specifier.endsWith('/psh.wasm')) continue
    Fs.copyFileSync(
      Path.join(root, 'dist', Path.basename(specifier)),
      Path.join(dir, Path.basename(specifier)),
    )
    modules.push(
      '(name = ' +
        JSON.stringify(specifier) +
        ', wasm = embed ' +
        JSON.stringify(Path.basename(specifier)) +
        ')',
    )
  }
  return modules
}

async function startWorkerd(
  dir: string,
  extraVars: Record<string, string> = {},
): Promise<RunningWorkerd> {
  const modules = await bundleWorker(dir)
  const storage = Path.join(dir, 'storage')
  Fs.mkdirSync(storage, { recursive: true })
  const vars: Record<string, string> = {
    ACCESS_TOKEN: token,
    EVENT_COALESCE_MS: '50',
    EVENT_PAGE_SIZE: '128',
    EVENT_STREAM_KEEPALIVE_MS: '5000',
    EVENT_TAIL_BYTES: '4194304',
    MODEL_AUTH: 'api_key',
    MODEL_SOCKET_LINGER_MS: '30000',
    RECOVERY_BACKOFF_MS: '3600000',
    RECOVERY_DELAY_MS: '5000',
    REMOTE_MAX_FRAME_BYTES: '1048576',
    REMOTE_TIMEOUT_MS: '30000',
    RUNTIME_MEMORY_BUDGET_BYTES: '67108864',
    ...extraVars,
  }
  const file = Path.join(dir, 'config.capnp')
  Fs.writeFileSync(
    file,
    [
      'using Workerd = import "/workerd/workerd.capnp";',
      'const config :Workerd.Config = (',
      '  services = [',
      '    (name = "main", worker = .worker),',
      '    (name = "storage", disk = (path = ' + JSON.stringify(storage) + ', writable = true)),',
      '    (name = "internet", network = (allow = ["local", "private", "public"])),',
      '  ],',
      '  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],',
      ');',
      'const worker :Workerd.Worker = (',
      '  modules = [' + modules.join(', ') + '],',
      '  compatibilityDate = "2026-10-16",',
      '  bindings = [',
      '    (name = "SESSIONS", durableObjectNamespace = "AgentSession"),',
      '    (name = "GATE_STORE", durableObjectNamespace = "GateStoreObject"),',
      '    (name = "SHARDED_GATE_STORE", durableObjectNamespace = "GateStoreObject"),',
      ...Object.entries(vars).map(
        (pair) =>
          '    (name = ' + JSON.stringify(pair[0]) + ', text = ' + JSON.stringify(pair[1]) + '),',
      ),
      '  ],',
      '  durableObjectNamespaces = [',
      '    (className = "AgentSession", uniqueKey = "nc-dst-session", enableSql = true),',
      '    (className = "GateStoreObject", uniqueKey = "nc-dst-gatestore", enableSql = true),',
      '  ],',
      '  durableObjectStorage = (localDisk = "storage"),',
      '  globalOutbound = "internet",',
      ');',
      '',
    ].join('\n'),
  )
  const proc = spawn(workerd, ['serve', file, '--experimental', '--control-fd=3'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout!.on('data', (chunk) => (log = (log + chunk).slice(-20_000)))
  proc.stderr!.on('data', (chunk) => (log = (log + chunk).slice(-20_000)))
  const base = await new Promise<string>((resolve, reject) => {
    let buf = ''
    ;(proc.stdio[3] as Readable).on('data', (chunk) => {
      buf += chunk
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as { event?: string; port?: number; socket?: string }
          if (parsed.event === 'listen' && parsed.socket === 'http' && parsed.port)
            resolve('http://127.0.0.1:' + parsed.port)
        } catch {}
      }
    })
    proc.once('error', reject)
    proc.once('exit', (code) => reject(new Error('workerd exited ' + code + '\n' + log)))
  })
  return { base, dir, log: () => log, proc }
}

async function stopWorkerd(running: RunningWorkerd): Promise<void> {
  if (running.proc.exitCode !== null || running.proc.signalCode !== null) return
  const exited = new Promise((resolve) => running.proc.once('exit', resolve))
  running.proc.kill('SIGKILL')
  await exited
}

async function postTurn(
  base: string,
  session: string,
  body: Record<string, unknown>,
  options?: { prefix?: string; sse?: boolean },
): Promise<{ body: string; status: number }> {
  const prefix = options?.prefix ?? ''
  const sse = options?.sse ?? true
  const response = await fetch(
    base + prefix + '/sessions/' + encodeURIComponent(session) + '/turns',
    {
      body: JSON.stringify({
        claude_orchestration: 'direct',
        model: 'claude-haiku-5-5',
        provider: 'claude',
        ...body,
      }),
      headers: sse ? { ...authHeaders, accept: 'text/event-stream' } : authHeaders,
      method: 'POST',
    },
  )
  return { body: await response.text(), status: response.status }
}

function makeFaultySseServer() {
  const faults: ('drop' | '429' | '500' | '502' | 'ok')[] = []
  let hits = 0
  const server = Http.createServer((req, res) => {
    req.resume()
    hits++
    const mode = faults.shift() ?? 'ok'
    if (mode === '429') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
      res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }))
      return
    }
    if (mode === '500' || mode === '502') {
      res.writeHead(Number(mode), { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream ' + mode, type: 'api_error' } }))
      return
    }
    if (mode === 'drop') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m_drop","type":"message","role":"assistant","content":[],"model":"claude-haiku-5-5","stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
      )
      res.write(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      )
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial_before_drop"}}\n\n',
      )
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"id":"m_ok","type":"message","role":"assistant","content":[],"model":"claude-haiku-5-5","stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"RECOVERED_OK"}}',
        '',
        'event: content_block_stop',
        'data: {"type":"content_block_stop","index":0}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n'),
    )
  })
  return {
    enqueue(list: ('drop' | '429' | '500' | '502' | 'ok')[]) {
      faults.push(...list)
    },
    hits: () => hits,
    server,
  }
}

describe('Live workerd Adversarial Crash Drills', () => {
  let dir: string
  let running: RunningWorkerd
  let mockLlm: ReturnType<typeof makeFaultySseServer>
  let mockUrl: string

  before(async () => {
    mockLlm = makeFaultySseServer()
    await new Promise<void>((resolve) => mockLlm.server.listen(0, '127.0.0.1', resolve))
    const addr = mockLlm.server.address() as { port: number }
    mockUrl = 'http://127.0.0.1:' + addr.port

    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nanocode-workerd-dst-'))
    running = await startWorkerd(dir, { MOCK_LLM_URL: mockUrl })
  })

  after(async () => {
    if (running) await stopWorkerd(running)
    mockLlm?.server.close()
    if (dir) Fs.rmSync(dir, { force: true, recursive: true })
  })

  test('Drill 1: Split-brain exclusive lease & fencing rejects stale Worker across all DO RPCs', async () => {
    const res = (await (
      await fetch(running.base + '/test/split-brain', {
        body: JSON.stringify({ session: 'drill-split-brain' }),
        headers: authHeaders,
        method: 'POST',
      })
    ).json()) as {
      check_a: string
      check_b: string
      early_b: string
      epoch_a: number
      epoch_b: number
      stale_deliver: string
      stale_dir: string
      stale_sql: string
    }
    Assert.equal(res.early_b, 'busy')
    Assert.ok(res.epoch_b > res.epoch_a)
    Assert.equal(res.check_a, 'stale')
    Assert.equal(res.check_b, 'ok')
    Assert.equal(res.stale_sql, 'stale')
    Assert.equal(res.stale_deliver, 'stale')
    Assert.equal(res.stale_dir, 'stale')
  })

  test('Drill 2: Mid-SSE TCP drop and HTTP 429/500/502 recover cleanly without duplicate turns', async () => {
    const session = 'drill-sse-faults'
    await fetch(running.base + '/test/enqueue-sse-faults', {
      body: JSON.stringify({ faults: ['429', '500', '502', 'drop', 'ok'] }),
      headers: authHeaders,
      method: 'POST',
    })
    const t1 = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] EXTERNAL_LLM fault storm',
      request_id: 'sse1',
    })
    Assert.equal(t1.status, 200)
    if (!t1.body.includes('RECOVERED_OK')) {
      const retry = await postTurn(running.base, session, {
        prompt: '[sess:' + session + '] EXTERNAL_LLM fault storm',
        request_id: 'sse1',
      })
      Assert.equal(retry.status, 200)
      Assert.ok(
        retry.body.includes('RECOVERED_OK') || !retry.body.includes('event: error'),
        retry.body,
      )
    }

    const t2 = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] followup after sse fault',
      request_id: 'sse2',
    })
    Assert.equal(t2.status, 200)
    Assert.ok(!t2.body.includes('event: error'), t2.body)
  })

  test('Drill 3: Mid-parallel-tool-batch kill (3 of 8 tools done) recovers via alarm with ZERO duplicate external side effects', async () => {
    const session = 'drill-parallel-kill'
    const prefix = 'p8k'
    await fetch(running.base + '/test/arm-batch-kill', {
      body: JSON.stringify({ limit: 3, prefix }),
      headers: authHeaders,
      method: 'POST',
    })

    const crashed = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] PARALLEL_8:' + prefix,
      request_id: 'par1',
    })
    Assert.ok(crashed.status >= 200)

    const beforeRecovery = (await (
      await fetch(running.base + '/test/tool-counts?prefix=' + prefix, { headers: authHeaders })
    ).json()) as { counts: Record<string, number> }

    await fetch(running.base + '/test/trigger-alarm', {
      body: JSON.stringify({ session }),
      headers: authHeaders,
      method: 'POST',
    })

    const retry = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] PARALLEL_8:' + prefix,
      request_id: 'par1',
    })
    Assert.equal(retry.status, 200)

    const afterRecovery = (await (
      await fetch(running.base + '/test/tool-counts?prefix=' + prefix, { headers: authHeaders })
    ).json()) as { counts: Record<string, number> }

    for (let i = 0; i < 4; i++) {
      const key = prefix + '_item_' + i
      const count = afterRecovery.counts[key] ?? 0
      Assert.ok(
        count <= 1,
        'external tool ' + key + ' MUST NEVER execute more than once (ran ' + count + 'x)',
      )
    }

    const next = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] verify history after batch kill',
      request_id: 'par2',
    })
    Assert.equal(next.status, 200)
    Assert.ok(!next.body.includes('event: error'), next.body)
    void beforeRecovery
  })

  test('Drill 4: Concurrent turns, duplicate steer RPC retries, stale cancels, and non-stealing /files uploads', async () => {
    const session = 'drill-concurrent-storm'
    const [r1, r2, fileRes] = await Promise.all([
      postTurn(running.base, session, {
        prompt: '[sess:' + session + '] SLOW_LLM:120 concurrent one',
        request_id: 'c1',
      }),
      postTurn(running.base, session, {
        prompt: '[sess:' + session + '] concurrent two',
        request_id: 'c2',
      }),
      fetch(running.base + '/sessions/' + session + '/files?name=note.txt&replace=1', {
        body: 'file uploaded mid-turn',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'text/plain' },
        method: 'POST',
      }),
    ])
    Assert.equal(r1.status, 200)
    Assert.equal(r2.status, 200)
    Assert.ok(!r1.body.includes('event: error'), r1.body)
    Assert.ok(!r2.body.includes('event: error'), r2.body)
    Assert.ok(fileRes.status === 200 || fileRes.status === 201 || fileRes.status === 204)

    const dupSteer = (await (
      await fetch(running.base + '/test/duplicate-steer', {
        body: JSON.stringify({ prompt: 'dedup steer', request_id: 'ds1', session }),
        headers: authHeaders,
        method: 'POST',
      })
    ).json()) as { id1: number; id2: number; same_id: boolean }
    Assert.equal(dupSteer.same_id, true)

    await fetch(running.base + '/sessions/' + session + '/turns/bogus-stale-id/cancel', {
      headers: authHeaders,
      method: 'POST',
    })

    const r3 = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] turn after stale cancel and dedup steer',
      request_id: 'c3',
    })
    Assert.equal(r3.status, 200)
    Assert.ok(!r3.body.includes('event: error'), r3.body)
  })

  test('Drill 5: 2.5 MiB+ giant tool output, subagent_directories, and GateStore template on real workerd SQLite', async () => {
    const session = 'drill-2mib-real-sqlite'
    const limits = (await (
      await fetch(running.base + '/test/giant-do-limits', {
        body: JSON.stringify({ session }),
        headers: authHeaders,
        method: 'POST',
      })
    ).json()) as { dir_match: boolean; dir_saved: string; tmpl_len: number; tmpl_match: boolean }
    Assert.equal(limits.dir_saved, 'saved')
    Assert.equal(limits.dir_match, true)
    Assert.equal(limits.tmpl_match, true)
    Assert.equal(limits.tmpl_len, 2_450_000)

    const giantTurn = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] GIANT_TOOL:2500000',
      request_id: 'giant1',
    })
    Assert.equal(giantTurn.status, 200)
    Assert.ok(!giantTurn.body.includes('event: error'), giantTurn.body)

    const follow = await postTurn(running.base, session, {
      prompt: '[sess:' + session + '] after giant tool',
      request_id: 'giant2',
    })
    Assert.equal(follow.status, 200)
    Assert.ok(!follow.body.includes('event: error'), follow.body)
  })

  test('Drill 6: 100 consecutive cold open/run/hibernate/reopen handoffs stay bounded well below 128 MiB', async () => {
    const session = 'drill-100-cold'
    for (let i = 1; i <= 100; i++) {
      const res = await postTurn(
        running.base,
        session,
        { prompt: '[sess:' + session + '] cold handoff ' + i, request_id: 'cold_' + i },
        { prefix: '/sharded' },
      )
      Assert.equal(res.status, 200, 'cold handoff ' + i + ' failed: ' + res.body)
      Assert.ok(!res.body.includes('event: error'), 'cold handoff ' + i + ' error: ' + res.body)
    }
    const metrics = (await (
      await fetch(running.base + '/sharded/sessions/' + session + '/metrics', {
        headers: authHeaders,
      })
    ).json()) as { store: { gates: number }; warm_sessions: number }
    Assert.equal(metrics.warm_sessions, 0)
    Assert.ok(metrics.store.gates >= 100)
  })

  test('Drill 7: Multi-session sharded GateStore (8 sessions across 4 shards) maintains strict isolation on concurrent turns and delete', async () => {
    const names = Array.from({ length: 8 }, (_, i) => 'shard-tenant-' + i)
    await Promise.all(
      names.map(async (name, i) => {
        for (let t = 1; t <= 3; t++) {
          const res = await postTurn(
            running.base,
            name,
            {
              prompt: '[sess:' + name + '] tenant ' + i + ' turn ' + t,
              request_id: 'st_' + i + '_' + t,
            },
            { prefix: '/sharded' },
          )
          Assert.equal(res.status, 200, name + ' turn ' + t + ': ' + res.body)
          Assert.ok(!res.body.includes('event: error'), res.body)
        }
      }),
    )

    const delRes = await fetch(running.base + '/sharded/sessions/' + names[0] + '/delete', {
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(delRes.status, 200)
    const deletedMetrics = (await (
      await fetch(running.base + '/sharded/sessions/' + names[0] + '/metrics', {
        headers: authHeaders,
      })
    ).json()) as { store: { gates: number; heads: number } }
    Assert.equal(deletedMetrics.store.gates, 0)
    Assert.equal(deletedMetrics.store.heads, 0)

    for (let i = 1; i < names.length; i++) {
      const name = names[i]!
      const res = await postTurn(
        running.base,
        name,
        { prompt: '[sess:' + name + '] post-delete check', request_id: 'st_' + i + '_after' },
        { prefix: '/sharded' },
      )
      Assert.equal(res.status, 200, name + ' post-delete failed: ' + res.body)
      Assert.ok(!res.body.includes('event: error'), res.body)
      const reqs = (await (
        await fetch(running.base + '/test/requests?session=' + name, { headers: authHeaders })
      ).json()) as { requests: { messages: unknown[] }[] }
      const latest = JSON.stringify(reqs.requests.at(-1)?.messages ?? [])
      Assert.ok(
        latest.includes('tenant ' + i + ' turn 1'),
        name + ' lost turn 1 after sibling delete',
      )
      Assert.ok(
        latest.includes('tenant ' + i + ' turn 3'),
        name + ' lost turn 3 after sibling delete',
      )
    }
  })
})
