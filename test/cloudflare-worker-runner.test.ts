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
import type * as Lease from '../src/cloudflare/internal/Lease.ts'

const here = Path.dirname(fileURLToPath(import.meta.url))
const root = Path.resolve(here, '..')
const workerd =
  typeof workerdModule === 'string'
    ? workerdModule
    : (workerdModule as unknown as { default: string }).default
const token = 'test-token'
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
    input: Path.join(here, 'cloudflare-worker-runner.worker.ts'),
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

function writeCapnp(
  dir: string,
  modules: readonly string[],
  extraVars: Record<string, string>,
  sessionClass = 'AgentSession',
): string {
  const storage = Path.join(dir, 'storage')
  Fs.mkdirSync(storage, { recursive: true })
  const vars: Record<string, string> = {
    ACCESS_TOKEN: token,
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
      '    (name = "SELF", service = "main"),',
      '    (name = "SESSIONS", durableObjectNamespace = ' + JSON.stringify(sessionClass) + '),',
      ...Object.entries(vars).map(
        (pair) =>
          '    (name = ' + JSON.stringify(pair[0]) + ', text = ' + JSON.stringify(pair[1]) + '),',
      ),
      '  ],',
      '  durableObjectNamespaces = [',
      '    (className = ' +
        JSON.stringify(sessionClass) +
        ', uniqueKey = "nc-wr-test-session", enableSql = true),',
      '  ],',
      '  durableObjectStorage = (localDisk = "storage"),',
      '  globalOutbound = "internet",',
      ');',
      '',
    ].join('\n'),
  )
  return file
}

async function startWorkerd(
  dir: string,
  extraVars: Record<string, string> = {},
): Promise<RunningWorkerd> {
  const modules = await bundleWorker(dir)
  const file = writeCapnp(dir, modules, extraVars)
  return launchWorkerd(dir, file)
}

async function launchWorkerd(dir: string, file: string): Promise<RunningWorkerd> {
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
  sse = true,
): Promise<{ body: string; status: number }> {
  const response = await fetch(base + '/sessions/' + encodeURIComponent(session) + '/turns', {
    body: JSON.stringify({
      claude_orchestration: 'direct',
      model: 'claude-haiku-5-5',
      provider: 'claude',
      ...body,
    }),
    headers: sse ? { ...authHeaders, accept: 'text/event-stream' } : authHeaders,
    method: 'POST',
  })
  return { body: await response.text(), status: response.status }
}

describe('Cloudflare WorkerRunner App parity, migration, and lease fencing', () => {
  let dir: string
  let running: RunningWorkerd

  before(async () => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-wr-'))
    running = await startWorkerd(dir, { MODEL_DELAY_FIXED_MS: '0', SUBSCRIBED: '0' })
  })

  after(async () => {
    await stopWorkerd(running)
    Fs.rmSync(dir, { force: true, recursive: true })
  })

  test('DO stays asleep during delayed model calls and warm turns take 1 RPC', async () => {
    const delayDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-delay-'))
    const delayed = await startWorkerd(delayDir, { MODEL_DELAY_FIXED_MS: '150' })
    try {
      const session = 'sleep-check'
      for (let k = 1; k <= 5; k++) {
        const res = await postTurn(delayed.base, session, {
          prompt: 'USE_TOOL sleep turn ' + k,
          request_id: 's' + k,
        })
        Assert.equal(res.status, 200)
        Assert.ok(!res.body.includes('event: error'), res.body)
      }
      const inspect = (await (
        await fetch(delayed.base + '/test/inspect?session=' + session, { headers: authHeaders })
      ).json()) as {
        active_ms: number
        rpc_breakdown: Record<string, number>
        tables: Record<string, number>
      }
      const metrics = (await (
        await fetch(delayed.base + '/sessions/' + session + '/metrics', { headers: authHeaders })
      ).json()) as { mode: string; resident_runtimes: number }
      const reqs = (await (
        await fetch(delayed.base + '/test/requests?session=' + session, { headers: authHeaders })
      ).json()) as { requests: { messages: unknown[] }[] }

      Assert.equal(metrics.mode, 'worker-runner')
      Assert.equal(metrics.resident_runtimes, 0)
      Assert.equal(inspect.rpc_breakdown.begin, 1)
      Assert.equal(inspect.tables.mws_gate, 5)
      Assert.equal(inspect.tables.nanocode_log, undefined)
      Assert.ok(
        inspect.active_ms < 100,
        'expected total DO active_ms across 5x300ms turns to stay < 100ms, got ' +
          inspect.active_ms,
      )
      Assert.equal(reqs.requests.length, 10)
      Assert.ok(JSON.stringify(reqs.requests.at(-1)!.messages).includes('sleep turn 1'))
      Assert.ok(JSON.stringify(reqs.requests.at(-1)!.messages).includes('sleep turn 5'))
    } finally {
      await stopWorkerd(delayed)
      Fs.rmSync(delayDir, { force: true, recursive: true })
    }
  })

  test('A turn whose model call the provider rejects with 400 fails after one call, streamed or not', async () => {
    const requests = async (session: string) =>
      (
        (await (
          await fetch(running.base + '/test/requests?session=' + session, { headers: authHeaders })
        ).json()) as { requests: unknown[] }
      ).requests.length
    const read = async (session: string) =>
      (await (
        await fetch(running.base + '/sessions/' + session + '/turns/rj1', { headers: authHeaders })
      ).json()) as { error?: string; status?: string }

    const queued = await postTurn(
      running.base,
      'reject-queued',
      { prompt: 'REJECT_400 q', request_id: 'rj1' },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    let report = await read('reject-queued')
    for (let poll = 0; poll < 100 && report.status !== 'failed'; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      report = await read('reject-queued')
    }
    Assert.equal(report.status, 'failed', JSON.stringify(report))
    Assert.match(report.error ?? '', /HTTP 400/)

    const streamed = await postTurn(running.base, 'reject-streamed', {
      prompt: 'REJECT_400 s',
      request_id: 'rj1',
    })
    Assert.equal(streamed.status, 200)
    Assert.match(streamed.body, /"type":"result","request_id":"rj1","status":"failed"/)
    Assert.equal((await read('reject-streamed')).status, 'failed')

    await new Promise((resolve) => setTimeout(resolve, 1500))
    for (const session of ['reject-queued', 'reject-streamed']) {
      Assert.equal((await read(session)).status, 'failed')
      const again = await postTurn(
        running.base,
        session,
        { prompt: 'REJECT_400 ' + (session === 'reject-queued' ? 'q' : 's'), request_id: 'rj1' },
        false,
      )
      Assert.equal(again.status, 200, again.body)
      Assert.equal(await requests(session), 1, session + ' called the model again')
    }
  })

  test('A turn submitted while another runs is queued at once, and a steer reaches the running turn', async () => {
    const queueDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-queue-'))
    const slow = await startWorkerd(queueDir, { MODEL_DELAY_FIXED_MS: '1500' })
    try {
      const session = 'queue-behind'
      const requests = async () =>
        (
          (await (
            await fetch(slow.base + '/test/requests?session=' + session, { headers: authHeaders })
          ).json()) as { requests: { messages: unknown[] }[] }
        ).requests
      const read = async (id: string) =>
        (
          (await (
            await fetch(slow.base + '/sessions/' + session + '/turns/' + id, {
              headers: authHeaders,
            })
          ).json()) as { status?: string }
        ).status

      const first = await postTurn(
        slow.base,
        session,
        { prompt: 'first turn', request_id: 'qb1' },
        false,
      )
      Assert.equal(first.status, 202, first.body)
      for (let poll = 0; poll < 100 && (await requests()).length === 0; poll++)
        await new Promise((resolve) => setTimeout(resolve, 20))

      let started = performance.now()
      const second = await postTurn(
        slow.base,
        session,
        { prompt: 'second turn', request_id: 'qb2' },
        false,
      )
      const queuedMs = performance.now() - started
      Assert.equal(second.status, 202, second.body)
      Assert.match(second.body, /"status":"queued"/)
      Assert.ok(
        queuedMs < 700,
        'a turn submitted during another waited ' + Math.round(queuedMs) + ' ms',
      )

      started = performance.now()
      const again = await postTurn(
        slow.base,
        session,
        { prompt: 'first turn', request_id: 'qb1' },
        false,
      )
      Assert.equal(again.status, 202, again.body)
      Assert.ok(performance.now() - started < 700, 'resubmitting the running turn waited')

      started = performance.now()
      const steer = await postTurn(
        slow.base,
        session,
        { prompt: 'STEER_DURING_TURN', request_id: 'qb-steer', steer: true },
        false,
      )
      Assert.equal(steer.status, 200, steer.body)
      Assert.match(steer.body, /"status":"steered"/)
      Assert.ok(performance.now() - started < 700, 'a steer during a turn waited')
      const third = await postTurn(
        slow.base,
        session,
        { prompt: 'third turn', request_id: 'qb3' },
        false,
      )
      Assert.equal(third.status, 202, third.body)
      const cancelled = await fetch(slow.base + '/sessions/' + session + '/turns/qb3/cancel', {
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(cancelled.status, 202, await cancelled.text())

      for (
        let poll = 0;
        poll < 300 && ((await read('qb1')) !== 'completed' || (await read('qb2')) !== 'completed');
        poll++
      )
        await new Promise((resolve) => setTimeout(resolve, 50))
      Assert.deepEqual(
        [await read('qb1'), await read('qb2'), await read('qb3')],
        ['completed', 'completed', 'cancelled'],
      )
      const bodies = (await requests()).map((entry) => JSON.stringify(entry.messages))
      const steered = bodies.findIndex((text) => text.includes('STEER_DURING_TURN'))
      const queued = bodies.findIndex((text) => text.includes('second turn'))
      Assert.ok(steered > 0, 'no model request carried the steer: ' + bodies.length + ' requests')
      Assert.ok(queued > 0, 'no model request carried the queued turn')
      Assert.ok(
        !bodies[0]!.includes('second turn'),
        'the queued turn ran before the first finished',
      )
      Assert.ok(
        !bodies.some((text) => text.includes('third turn')),
        'the cancelled queued turn ran',
      )
      const inspect = (await (
        await fetch(slow.base + '/test/inspect?session=' + session, { headers: authHeaders })
      ).json()) as { tables: Record<string, number> }
      Assert.equal(inspect.tables.pending_turns ?? 0, 0, 'a turn stayed in pending_turns')
    } finally {
      await stopWorkerd(slow)
      Fs.rmSync(queueDir, { force: true, recursive: true })
    }
  })

  test('Cancelling a running turn whose model stream hangs ends it cancelled', async () => {
    const hangDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-hang-'))
    const hung = await startWorkerd(hangDir, {})
    try {
      const session = 'hung-cancel'
      const requests = async () =>
        (
          (await (
            await fetch(hung.base + '/test/requests?session=' + session, { headers: authHeaders })
          ).json()) as { requests: unknown[] }
        ).requests.length
      const read = async (id: string) =>
        (
          (await (
            await fetch(hung.base + '/sessions/' + session + '/turns/' + id, {
              headers: authHeaders,
            })
          ).json()) as { status?: string }
        ).status

      const queued = await postTurn(
        hung.base,
        session,
        { prompt: 'HANG_STREAM now', request_id: 'hc1' },
        false,
      )
      Assert.equal(queued.status, 202, queued.body)
      for (let poll = 0; poll < 100 && (await requests()) === 0; poll++)
        await new Promise((resolve) => setTimeout(resolve, 20))
      Assert.equal(await requests(), 1)

      const started = performance.now()
      const cancel = await fetch(hung.base + '/sessions/' + session + '/turns/hc1/cancel', {
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(cancel.status, 202, await cancel.text())
      let status = await read('hc1')
      for (let poll = 0; poll < 100 && status !== 'cancelled'; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        status = await read('hc1')
      }
      Assert.equal(
        status,
        'cancelled',
        'the hung turn read ' +
          status +
          ' after ' +
          Math.round(performance.now() - started) +
          ' ms',
      )
      Assert.equal(await requests(), 1, 'the cancelled turn called the model again')

      const next = await postTurn(
        hung.base,
        session,
        { prompt: 'after the cancel', request_id: 'hc2' },
        false,
      )
      Assert.equal(next.status, 202, next.body)
      for (let poll = 0; poll < 100 && (await read('hc2')) !== 'completed'; poll++)
        await new Promise((resolve) => setTimeout(resolve, 50))
      Assert.equal(await read('hc2'), 'completed')
    } finally {
      await stopWorkerd(hung)
      Fs.rmSync(hangDir, { force: true, recursive: true })
    }
  })

  test('Cancelling and immediately deleting a session aborts its in-flight model request', async () => {
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-cancel-delete-'))
    const worker = await startWorkerd(dir, {})
    try {
      const session = 'cancel-delete-abort'
      const stats = async () =>
        (await (
          await fetch(worker.base + '/test/requests?session=' + session, { headers: authHeaders })
        ).json()) as { aborts: number; requests: unknown[] }

      const queued = await postTurn(
        worker.base,
        session,
        { prompt: 'HANG_BEFORE_HEADERS now', request_id: 'cd1' },
        false,
      )
      Assert.equal(queued.status, 202, queued.body)
      for (let poll = 0; poll < 100 && (await stats()).requests.length === 0; poll++)
        await new Promise((resolve) => setTimeout(resolve, 20))
      Assert.equal((await stats()).requests.length, 1)

      const cancel = await fetch(worker.base + '/sessions/' + session + '/turns/cd1/cancel', {
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(cancel.status, 202, await cancel.text())
      const del = await fetch(worker.base + '/test/delete-session', {
        body: JSON.stringify({ session }),
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(del.status, 200, await del.text())
      // By the time cancel + delete return, the in-flight model request must already be aborted.
      const after = await stats()
      Assert.equal(after.aborts, 1, 'expected in-flight model request to be aborted immediately')
      Assert.ok(
        !worker.log().includes('Uncaught Error: session deleted'),
        'unexpected session deleted error in worker log: ' + worker.log(),
      )
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(dir, { force: true, recursive: true })
    }
  })

  test('A cold Codex or Claude session forwards thinking on its first model request', async () => {
    const codexSession = 'cold-codex-thinking'
    const codexTurn = await postTurn(running.base, codexSession, {
      model: 'gpt-6.2-astra',
      prompt: 'hello codex max',
      provider: 'codex',
      request_id: 'ct1',
      thinking: 'max',
    })
    Assert.equal(codexTurn.status, 200, codexTurn.body)
    const codexReqs = (await (
      await fetch(running.base + '/test/requests?session=' + codexSession, { headers: authHeaders })
    ).json()) as { requests: { model?: string; reasoning?: { effort?: string } }[] }
    Assert.equal(codexReqs.requests.length, 1, JSON.stringify(codexReqs))
    Assert.equal(
      codexReqs.requests[0]?.reasoning?.effort,
      'max',
      JSON.stringify(codexReqs.requests[0]),
    )

    const claudeSession = 'cold-claude-thinking'
    const claudeTurn = await postTurn(running.base, claudeSession, {
      model: 'claude-opus-5-5',
      prompt: 'hello claude max',
      provider: 'claude',
      request_id: 'cl1',
      thinking: 'max',
    })
    Assert.equal(claudeTurn.status, 200, claudeTurn.body)
    const claudeReqs = (await (
      await fetch(running.base + '/test/requests?session=' + claudeSession, {
        headers: authHeaders,
      })
    ).json()) as { requests: { model?: string; output_config?: { effort?: string } }[] }
    Assert.equal(claudeReqs.requests.length, 1, JSON.stringify(claudeReqs))
    Assert.equal(
      claudeReqs.requests[0]?.output_config?.effort,
      'max',
      JSON.stringify(claudeReqs.requests[0]),
    )
  })

  test('A stored Codex turn reads back with its model', async () => {
    const session = 'codex-report'
    const queued = await postTurn(
      running.base,
      session,
      { model: 'gpt-6.1-sol', prompt: 'hello codex', provider: 'codex', request_id: 'cx1' },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    let report: { ok?: { message?: string; model?: string }; status?: string } = {}
    for (let poll = 0; poll < 100 && report.status !== 'completed'; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      report = (await (
        await fetch(running.base + '/sessions/' + session + '/turns/cx1', { headers: authHeaders })
      ).json()) as typeof report
    }
    Assert.equal(report.status, 'completed', JSON.stringify(report))
    Assert.equal(report.ok?.message, 'codex reply')
    Assert.equal(report.ok?.model, 'gpt-6.1-sol', JSON.stringify(report))
  })

  test('A reopened turn looks up the subscription while its lease is taken', async () => {
    const overlapDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-overlap-'))
    const delays = {
      BEGIN_DELAY_MS: '500',
      MODEL_DELAY_FIXED_MS: '0',
      SUBSCRIPTION_DELAY_MS: '500',
    }
    let worker = await startWorkerd(overlapDir, delays)
    try {
      const session = 'overlap'
      const first = await postTurn(worker.base, session, { prompt: 'first', request_id: 'ov1' })
      Assert.equal(first.status, 200)
      await stopWorkerd(worker)
      worker = await launchWorkerd(overlapDir, Path.join(overlapDir, 'config.capnp'))

      const started = performance.now()
      const reopened = await postTurn(worker.base, session, { prompt: 'second', request_id: 'ov2' })
      const elapsed = performance.now() - started
      Assert.equal(reopened.status, 200)
      Assert.match(reopened.body, /"type":"result","request_id":"[^"]+","status":"completed"/)
      Assert.ok(elapsed < 900, 'reopen took ' + Math.round(elapsed) + ' ms')
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(overlapDir, { force: true, recursive: true })
    }
  })

  test('A workspace with only a Python service runs python3 on it', async () => {
    const sciDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-sci-'))
    const worker = await startWorkerd(sciDir, { MODEL_DELAY_FIXED_MS: '0', PYTHON_SCI: '1' })
    try {
      const session = 'python-service'
      const ran = await postTurn(worker.base, session, {
        prompt: 'USE_BASH python3 -c "print(1)"',
        request_id: 'py1',
      })
      Assert.equal(ran.status, 200)
      Assert.match(ran.body, /"type":"result","request_id":"py1","status":"completed"/)
      const requests = (await (
        await fetch(worker.base + '/test/requests?session=' + session, { headers: authHeaders })
      ).json()) as { requests: { messages: unknown[] }[] }
      Assert.match(JSON.stringify(requests.requests.at(-1)!.messages), /sci ran -c print\(1\)/)
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(sciDir, { force: true, recursive: true })
    }
  })

  test('A turn older than the retained window reads from the gate log after a restart', async () => {
    const oldDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-old-'))
    let worker = await startWorkerd(oldDir, { MODEL_DELAY_FIXED_MS: '0' })
    try {
      const session = 'old-turns'
      const read = async (requestId: string) => {
        const response = await fetch(worker.base + '/sessions/' + session + '/turns/' + requestId, {
          headers: authHeaders,
        })
        return { body: await response.text(), status: response.status }
      }

      for (let k = 1; k <= 18; k++) {
        const res = await postTurn(worker.base, session, {
          prompt: 'old turn ' + k,
          request_id: 'old' + k,
        })
        Assert.equal(res.status, 200)
        Assert.ok(!res.body.includes('event: error'), res.body)
      }
      const warmOld = await read('old1')
      const warmNew = await read('old18')
      Assert.equal(warmOld.status, 200)
      Assert.equal(warmNew.status, 200)

      await stopWorkerd(worker)
      worker = await launchWorkerd(oldDir, Path.join(oldDir, 'config.capnp'))

      const coldOld = await read('old1')
      const coldMiddle = await read('old9')
      const coldNew = await read('old18')
      Assert.equal(coldOld.status, 200, coldOld.body)
      Assert.equal(coldMiddle.status, 200, coldMiddle.body)
      Assert.equal(coldNew.status, 200, coldNew.body)
      Assert.equal(coldOld.body, warmOld.body)
      Assert.equal(coldNew.body, warmNew.body)
      for (const [read, k] of [
        [coldOld, 1],
        [coldMiddle, 9],
        [coldNew, 18],
      ] as const) {
        const report = JSON.parse(read.body) as {
          ok?: { message?: string }
          request_id: string
          status: string
        }
        Assert.equal(report.request_id, 'old' + k)
        Assert.equal(report.status, 'completed')
        Assert.equal(report.ok?.message, 'reply:old turn ' + k)
      }
      Assert.equal((await read('old-unknown')).status, 404)
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(oldDir, { force: true, recursive: true })
    }
  })
  test('GET /turns/<id> answers the same report warm and cold', async () => {
    const shapeDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-shape-'))
    let worker = await startWorkerd(shapeDir, { MODEL_DELAY_FIXED_MS: '0' })
    try {
      const session = 'turn-shape'
      const read = async (requestId: string) => {
        const response = await fetch(worker.base + '/sessions/' + session + '/turns/' + requestId, {
          headers: authHeaders,
        })
        return { body: await response.text(), status: response.status }
      }
      for (const requestId of ['shape1', 'shape2']) {
        const res = await postTurn(worker.base, session, {
          prompt: 'shape ' + requestId,
          request_id: requestId,
        })
        Assert.equal(res.status, 200)
        Assert.ok(!res.body.includes('event: error'), res.body)
      }
      const warm = [await read('shape1'), await read('shape2')]

      await stopWorkerd(worker)
      worker = await launchWorkerd(shapeDir, Path.join(shapeDir, 'config.capnp'))
      const cold = [await read('shape1'), await read('shape2')]

      for (const [index, requestId] of ['shape1', 'shape2'].entries()) {
        Assert.equal(warm[index]!.status, 200, warm[index]!.body)
        Assert.equal(cold[index]!.status, 200, cold[index]!.body)
        Assert.deepEqual(JSON.parse(cold[index]!.body), JSON.parse(warm[index]!.body))
        const report = JSON.parse(cold[index]!.body) as {
          ok?: { message?: string }
          request_id: string
          status: string
        }
        Assert.equal(report.request_id, requestId)
        Assert.equal(report.status, 'completed')
        Assert.equal(report.ok?.message, 'reply:shape ' + requestId)
      }
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(shapeDir, { force: true, recursive: true })
    }
  })

  test('Cold GET /turns/<id> serves settled reports from DO SQLite turn_reports with zero WASM/sqlRead RPCs', async () => {
    const zwDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-zerowasm-'))
    let worker = await startWorkerd(zwDir, { MODEL_DELAY_FIXED_MS: '0' })
    try {
      const session = 'zero-wasm-turn-read'
      const res = await postTurn(worker.base, session, {
        prompt: 'persisted settled report',
        request_id: 'zw1',
      })
      Assert.equal(res.status, 200)
      Assert.ok(!res.body.includes('event: error'), res.body)

      // Cold restart workerd so warm isolate cache is completely empty
      await stopWorkerd(worker)
      worker = await launchWorkerd(zwDir, Path.join(zwDir, 'config.capnp'))

      const before = (await (
        await fetch(worker.base + '/test/inspect?session=' + session, { headers: authHeaders })
      ).json()) as {
        rpc_breakdown: Record<string, number>
        tables: Record<string, number>
      }
      Assert.ok((before.tables.turn_reports ?? 0) >= 1, JSON.stringify(before.tables))

      const readRes = await fetch(worker.base + '/sessions/' + session + '/turns/zw1', {
        headers: authHeaders,
      })
      Assert.equal(readRes.status, 200)
      const report = (await readRes.json()) as {
        ok?: { message?: string }
        request_id: string
        status: string
      }
      Assert.equal(report.request_id, 'zw1')
      Assert.equal(report.status, 'completed')
      Assert.equal(report.ok?.message, 'reply:persisted settled report')

      const after = (await (
        await fetch(worker.base + '/test/inspect?session=' + session, { headers: authHeaders })
      ).json()) as {
        rpc_breakdown: Record<string, number>
      }
      // Must only call readOpen (1 RPC) and 0 sqlRead RPCs (no WASM runtime opened)
      Assert.equal((after.rpc_breakdown.readOpen ?? 0) - (before.rpc_breakdown.readOpen ?? 0), 1)
      Assert.equal((after.rpc_breakdown.sqlRead ?? 0) - (before.rpc_breakdown.sqlRead ?? 0), 0)
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(zwDir, { force: true, recursive: true })
    }
  })

  test('A settled turn writes its turn report row once', async () => {
    const onceDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-report-once-'))
    const worker = await startWorkerd(onceDir, { MODEL_DELAY_FIXED_MS: '0' })
    try {
      const session = 'turn-report-once'
      for (const requestId of ['once1', 'once2']) {
        const res = await postTurn(worker.base, session, {
          prompt: 'report once ' + requestId,
          request_id: requestId,
        })
        Assert.equal(res.status, 200)
        Assert.ok(!res.body.includes('event: error'), res.body)
      }
      const inspected = (await (
        await fetch(worker.base + '/test/inspect?session=' + session, { headers: authHeaders })
      ).json()) as {
        tables: Record<string, number>
        turn_report_rows_written: number
      }
      Assert.equal(inspected.tables.turn_reports, 2, JSON.stringify(inspected.tables))
      Assert.equal(inspected.turn_report_rows_written, 2)
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(onceDir, { force: true, recursive: true })
    }
  })

  test('Cold read-only turn and event reads skip workspace shell writes', async () => {
    const roDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-ro-ws-'))
    let worker = await startWorkerd(roDir, { MODEL_DELAY_FIXED_MS: '0' })
    try {
      const session = 'ro-workspace-session'
      const ran = await postTurn(worker.base, session, {
        prompt: 'hello readonly workspace',
        request_id: 'ro1',
      })
      Assert.equal(ran.status, 200, ran.body)
      Assert.ok(!ran.body.includes('event: error'), ran.body)

      const cleared = await fetch(worker.base + '/test/exec', {
        body: JSON.stringify({
          session,
          statements: [['DELETE FROM nanocode_files']],
        }),
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(cleared.status, 200, await cleared.text())

      await stopWorkerd(worker)
      worker = await launchWorkerd(roDir, Path.join(roDir, 'config.capnp'))

      const turn = await fetch(worker.base + '/sessions/' + session + '/turns/ro1', {
        headers: authHeaders,
      })
      const turnBody = await turn.text()
      Assert.equal(turn.status, 200, turnBody)
      const report = JSON.parse(turnBody) as {
        ok?: { message?: string }
        request_id: string
        status: string
      }
      Assert.equal(report.request_id, 'ro1')
      Assert.equal(report.status, 'completed')
      Assert.equal(report.ok?.message, 'reply:hello readonly workspace')

      const events = await fetch(
        worker.base + '/sessions/' + session + '/events?after=0&limit=32',
        {
          headers: authHeaders,
        },
      )
      const eventsBody = await events.text()
      Assert.equal(events.status, 200, eventsBody)
      const parsed = JSON.parse(eventsBody) as { events: unknown[] }
      Assert.ok(parsed.events.length > 0, eventsBody)
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(roDir, { force: true, recursive: true })
    }
  })

  test('Plans payer enforcement rejects unsubscribed plan payer and allows subscribed', async () => {
    const denied = await postTurn(
      running.base,
      'plan-denied',
      { payer: 'plan', prompt: 'hello plan', request_id: 'p1' },
      false,
    )
    Assert.equal(denied.status, 403)

    const allowed = await postTurn(
      running.base,
      'plan-deployment',
      { payer: 'deployment', prompt: 'hello deployment', request_id: 'p2' },
      true,
    )
    Assert.equal(allowed.status, 200)
    Assert.ok(!allowed.body.includes('event: error'))

    const subDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-sub-'))
    const subRunning = await startWorkerd(subDir, { SUBSCRIBED: '1' })
    try {
      const ok = await postTurn(
        subRunning.base,
        'plan-ok',
        { payer: 'plan', prompt: 'hello subscribed plan', request_id: 'p3' },
        true,
      )
      Assert.equal(ok.status, 200)
      Assert.ok(!ok.body.includes('event: error'))
      const reqs = (await (
        await fetch(subRunning.base + '/test/requests?session=plan-ok', { headers: authHeaders })
      ).json()) as { requests: { subscription: boolean }[] }
      Assert.equal(reqs.requests[0]?.subscription, true)
    } finally {
      await stopWorkerd(subRunning)
      Fs.rmSync(subDir, { force: true, recursive: true })
    }
  })

  test('Watchers, events pages, hands token + listing, and workspace /files work end-to-end', async () => {
    const session = 'parity-session'
    const t1 = await postTurn(running.base, session, { prompt: 'parity one', request_id: 'par1' })
    Assert.equal(t1.status, 200)

    const inspectUnwatched = (await (
      await fetch(running.base + '/test/inspect?session=' + session, { headers: authHeaders })
    ).json()) as { rpc_breakdown: Record<string, number> }
    Assert.equal(inspectUnwatched.rpc_breakdown.deliverEvents, undefined)

    const pageRes = await fetch(
      running.base + '/sessions/' + session + '/events?after=0&limit=50',
      {
        headers: authHeaders,
      },
    )
    Assert.equal(pageRes.status, 200)
    const page = (await pageRes.json()) as { events: unknown[] }
    Assert.ok(page.events.length > 0)

    const mintRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(mintRes.status, 200)
    const minted = (await mintRes.json()) as { token: string }
    Assert.ok(minted.token.startsWith('nch_'))

    const handsRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
    })
    Assert.equal(handsRes.status, 200)
    const hands = (await handsRes.json()) as { hands: unknown[]; tools_only: boolean }
    Assert.deepEqual(hands.hands, [])
    Assert.equal(hands.tools_only, true)

    const uploadRes = await fetch(
      running.base + '/sessions/' + session + '/files?name=note.txt&replace=1',
      {
        body: 'hello remote workspace',
        headers: { authorization: 'Bearer ' + token },
        method: 'POST',
      },
    )
    Assert.equal(uploadRes.status, 200)

    const downloadRes = await fetch(
      running.base + '/sessions/' + session + '/files/workspace/uploads/note.txt',
      { headers: { authorization: 'Bearer ' + token } },
    )
    Assert.equal(downloadRes.status, 200)
    Assert.equal(await downloadRes.text(), 'hello remote workspace')
  })

  test('Pending steer persists across Worker turns and cancel marks cancellation cleanly', async () => {
    const session = 'steer-cancel'
    const t1 = await postTurn(running.base, session, { prompt: 'initial turn', request_id: 'sc1' })
    Assert.equal(t1.status, 200)

    const steered = (await (
      await fetch(running.base + '/test/enqueue-steer', {
        body: JSON.stringify({ prompt: 'follow up steer', request_id: 'steer1', session }),
        headers: authHeaders,
        method: 'POST',
      })
    ).json()) as { accepted: boolean }
    Assert.equal(steered.accepted, true)

    const t2 = await postTurn(running.base, session, { prompt: 'second turn', request_id: 'sc2' })
    Assert.equal(t2.status, 200)

    const reqs = (await (
      await fetch(running.base + '/test/requests?session=' + session, { headers: authHeaders })
    ).json()) as { requests: { messages: unknown[] }[] }
    const serialized = JSON.stringify(reqs.requests.map((entry) => entry.messages))
    Assert.ok(serialized.includes('follow up steer'), 'expected pending steer to be drained')

    const cancelRes = await fetch(
      running.base + '/sessions/' + session + '/turns/sc-nonexistent/cancel',
      { headers: authHeaders, method: 'POST' },
    )
    Assert.ok(cancelRes.status === 200 || cancelRes.status === 202)
  })

  test('WebSocket watcher receives published events and WebSocket hand attaches to session', async () => {
    const session = 'ws-parity'
    const wsBase = running.base.replace(/^http:/, 'ws:')
    const watcher = new WebSocket(wsBase + '/sessions/' + session + '/socket', ['bearer', token])
    const received: string[] = []
    await new Promise<void>((resolve, reject) => {
      watcher.addEventListener('open', () => resolve(), { once: true })
      watcher.addEventListener('error', (event) => reject(event), { once: true })
    })
    watcher.addEventListener('message', (event) => {
      if (typeof event.data === 'string') received.push(event.data)
    })

    const t1 = await postTurn(running.base, session, {
      prompt: 'watched turn 1',
      request_id: 'ws1',
    })
    Assert.equal(t1.status, 200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    watcher.close()

    const inspectWatched = (await (
      await fetch(running.base + '/test/inspect?session=' + session, { headers: authHeaders })
    ).json()) as { rpc_breakdown: Record<string, number> }
    Assert.ok((inspectWatched.rpc_breakdown.deliverEvents ?? 0) >= 1)
    Assert.ok(received.length > 0, 'expected WebSocket watcher to receive events')

    const mintRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(mintRes.status, 200)
    const minted = (await mintRes.json()) as { token: string }

    const handWs = new WebSocket(wsBase + '/sessions/' + session + '/hands/devbox', [
      'bearer',
      minted.token,
    ])
    await new Promise<void>((resolve, reject) => {
      handWs.addEventListener('open', () => resolve(), { once: true })
      handWs.addEventListener('error', (event) => reject(event), { once: true })
    })
    handWs.send(
      JSON.stringify({
        capabilities: [],
        definitions: [],
        name: 'devbox',
        protocol_version: 1,
        tools_only: true,
        type: 'ready',
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const handsRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
    })
    Assert.equal(handsRes.status, 200)
    const hands = (await handsRes.json()) as { hands: { name: string }[] }
    Assert.ok(
      hands.hands.some((entry) => entry.name === 'devbox'),
      'expected attached hand devbox in ' + JSON.stringify(hands),
    )
    handWs.close()
  })

  test('Attached hand executes tools cleanly after /warm and across multiple turns without cross-request IoContext warnings', async () => {
    const session = 'hand-warm-turns'
    const wsBase = running.base.replace(/^http:/, 'ws:')
    const mintRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(mintRes.status, 200)
    const minted = (await mintRes.json()) as { token: string }

    const handWs = new WebSocket(wsBase + '/sessions/' + session + '/hands/devbox', [
      'bearer',
      minted.token,
    ])
    const received: Record<string, unknown>[] = []
    await new Promise<void>((resolve, reject) => {
      handWs.addEventListener('open', () => resolve(), { once: true })
      handWs.addEventListener('error', (event) => reject(event), { once: true })
    })
    handWs.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      const frame = JSON.parse(event.data) as { id?: number; operation?: unknown; type?: string }
      received.push(frame)
      if (frame.type === 'request' && typeof frame.id === 'number') {
        const isExec =
          typeof frame.operation === 'object' &&
          frame.operation !== null &&
          ('Execute' in frame.operation || 'Wait' in frame.operation)
        handWs.send(
          JSON.stringify({
            id: frame.id,
            result: {
              Ok: isExec ? { cell: null, output: 'ran:' + frame.id, success: true } : null,
            },
            type: 'reply',
          }),
        )
      }
    })
    handWs.send(
      JSON.stringify({
        capabilities: [],
        definitions: [],
        name: 'devbox',
        tools_only: false,
        type: 'catalog',
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    try {
      const warmRes = await fetch(running.base + '/sessions/' + session + '/warm', {
        body: JSON.stringify({
          claude_orchestration: 'code_mode',
          hand: 'devbox',
          model: 'claude-haiku-5-5',
          provider: 'claude',
        }),
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(warmRes.status, 204)

      const t1 = await postTurn(running.base, session, {
        claude_orchestration: 'code_mode',
        hand: 'devbox',
        prompt: 'USE_EXEC text("first")',
        request_id: 'hw1',
      })
      Assert.equal(t1.status, 200, t1.body)
      Assert.ok(!t1.body.includes('event: error'), t1.body)
      Assert.ok(t1.body.includes('ran:'), t1.body)

      const t2 = await postTurn(running.base, session, {
        claude_orchestration: 'code_mode',
        hand: 'devbox',
        prompt: 'USE_EXEC text("second")',
        request_id: 'hw2',
      })
      Assert.equal(t2.status, 200, t2.body)
      Assert.ok(!t2.body.includes('event: error'), t2.body)
      Assert.ok(t2.body.includes('ran:'), t2.body)

      const requestFrames = received.filter((frame) => frame.type === 'request')
      Assert.ok(requestFrames.length >= 2, JSON.stringify(received))

      const reportRes = await fetch(running.base + '/sessions/' + session + '/turns/hw1', {
        headers: authHeaders,
      })
      Assert.equal(reportRes.status, 200)
      const report = (await reportRes.json()) as { ok?: { usage?: { output_tokens?: number } } }
      Assert.ok(
        (report.ok?.usage?.output_tokens ?? 0) >= 8,
        'expected preserved output_tokens in ' + JSON.stringify(report),
      )
      Assert.ok(
        !running.log().includes('different request context'),
        'unexpected cross-request IoContext warning: ' + running.log(),
      )
    } finally {
      handWs.close()
    }
  })

  test('deleteSession during an in-flight hand remote_poll closes sockets cleanly without deadlocking other sessions', async () => {
    const session = 'hand-delete-inflight'
    const wsBase = running.base.replace(/^http:/, 'ws:')
    const mintRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(mintRes.status, 200)
    const minted = (await mintRes.json()) as { token: string }

    let gotRequestResolve: (() => void) | undefined
    const gotRequest = new Promise<void>((resolve) => {
      gotRequestResolve = resolve
    })
    const activeHand = new WebSocket(wsBase + '/sessions/' + session + '/hands/devbox', [
      'bearer',
      minted.token,
    ])
    const activeClosed = new Promise<[number, string]>((resolve) => {
      activeHand.addEventListener('close', (event) => resolve([event.code, event.reason]), {
        once: true,
      })
    })
    await new Promise<void>((resolve, reject) => {
      activeHand.addEventListener('open', () => resolve(), { once: true })
      activeHand.addEventListener('error', (event) => reject(event), { once: true })
    })
    activeHand.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      const frame = JSON.parse(event.data) as { type?: string }
      if (frame.type === 'request') gotRequestResolve?.()
    })
    activeHand.send(
      JSON.stringify({
        capabilities: [],
        definitions: [],
        name: 'devbox',
        tools_only: false,
        type: 'catalog',
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 100))

    const lateHand = new WebSocket(wsBase + '/sessions/' + session + '/hands/late', [
      'bearer',
      minted.token,
    ])
    await new Promise<void>((resolve, reject) => {
      lateHand.addEventListener('open', () => resolve(), { once: true })
      lateHand.addEventListener('error', (event) => reject(event), { once: true })
    })

    try {
      const queued = await postTurn(
        running.base,
        session,
        {
          claude_orchestration: 'code_mode',
          hand: 'devbox',
          prompt: 'USE_EXEC text("hang")',
          request_id: 'hd1',
        },
        false,
      )
      Assert.equal(queued.status, 202, queued.body)
      await Promise.race([
        gotRequest,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('timed out waiting for hand request')), 10_000),
        ),
      ])

      const started = Date.now()
      const delRes = await fetch(running.base + '/test/delete-session', {
        body: JSON.stringify({ session }),
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(delRes.status, 200, await delRes.text())
      const elapsed = Date.now() - started
      Assert.ok(elapsed < 5_000, 'deleteSession took too long: ' + elapsed + 'ms')

      const [activeCode, activeReason] = await Promise.race([
        activeClosed,
        new Promise<[number, string]>((_, reject) =>
          setTimeout(() => reject(new Error('active hand did not close')), 5_000),
        ),
      ])
      Assert.equal(activeCode, 1000)
      Assert.equal(activeReason, 'session deleted')
      // An uncataloged hand also receives the server Close frame (bare workerd holds the
      // client socket in CLOSING until the client sends a frame or closes its TCP side).
      const deadline = Date.now() + 2_000
      while (lateHand.readyState < WebSocket.CLOSING && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      Assert.ok(
        lateHand.readyState >= WebSocket.CLOSING,
        'expected late hand to enter CLOSING/CLOSED, got readyState=' + lateHand.readyState,
      )

      const nextTurn = await postTurn(running.base, 'hand-delete-next', {
        prompt: 'hello after delete',
        request_id: 'hd-next-1',
      })
      Assert.equal(nextTurn.status, 200, nextTurn.body)
      Assert.ok(!nextTurn.body.includes('event: error'), nextTurn.body)
      Assert.ok(
        !running.log().includes('different request context'),
        'unexpected cross-request IoContext warning: ' + running.log(),
      )
    } finally {
      activeHand.close()
      lateHand.close()
    }
  })

  test('Cold workerd restart resumes an interrupted hand turn by waiting for the persisted hand to reconnect', async () => {
    const session = 'hand-cold-recover'
    const mintRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(mintRes.status, 200)
    const minted = (await mintRes.json()) as { token: string }

    const connectHand = async (replyOutput?: string) => {
      const wsBase = running.base.replace(/^http:/, 'ws:')
      const ws = new WebSocket(wsBase + '/sessions/' + session + '/hands/devbox', [
        'bearer',
        minted.token,
      ])
      let gotRequestResolve: (() => void) | undefined
      const gotRequest = new Promise<void>((resolve) => {
        gotRequestResolve = resolve
      })
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true })
        ws.addEventListener('error', (event) => reject(event), { once: true })
      })
      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return
        const frame = JSON.parse(event.data) as { id?: number; operation?: unknown; type?: string }
        if (frame.type === 'request' && typeof frame.id === 'number') {
          gotRequestResolve?.()
          if (replyOutput !== undefined) {
            const isExec =
              typeof frame.operation === 'object' &&
              frame.operation !== null &&
              ('Execute' in frame.operation || 'Wait' in frame.operation)
            ws.send(
              JSON.stringify({
                id: frame.id,
                result: {
                  Ok: isExec ? { cell: null, output: replyOutput, success: true } : null,
                },
                type: 'reply',
              }),
            )
          }
        }
      })
      ws.send(
        JSON.stringify({
          capabilities: [],
          definitions: [],
          name: 'devbox',
          tools_only: false,
          type: 'catalog',
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      return { gotRequest, ws }
    }

    const first = await connectHand()
    const queued = await postTurn(
      running.base,
      session,
      {
        claude_orchestration: 'code_mode',
        hand: 'devbox',
        prompt: 'USE_EXEC_AFTER_CRASH text("recover")',
        request_id: 'hr1',
      },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    await first.gotRequest
    first.ws.close()

    await stopWorkerd(running)
    running = await launchWorkerd(dir, Path.join(dir, 'config.capnp'))

    // Trigger recovery BEFORE the hand reconnects.
    const probe = await fetch(running.base + '/sessions/' + session + '/turns/hr1', {
      headers: authHeaders,
    })
    Assert.equal(probe.status, 200, await probe.text())

    await new Promise((resolve) => setTimeout(resolve, 300))
    const second = await connectHand('recovered-hand-ok')
    try {
      let report: Record<string, unknown> = {}
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const res = await fetch(running.base + '/sessions/' + session + '/turns/hr1', {
          headers: authHeaders,
        })
        Assert.equal(res.status, 200)
        report = (await res.json()) as Record<string, unknown>
        if (report.status === 'completed' || report.status === 'failed') break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      Assert.equal(report.status, 'completed', JSON.stringify(report))
      Assert.ok(JSON.stringify(report).includes('recovered-hand-ok'), JSON.stringify(report))
      Assert.ok(!JSON.stringify(report).includes('not connected'), JSON.stringify(report))
    } finally {
      second.ws.close()
    }
  })

  test('Mid-turn hand disconnect and reconnect with a new connection ID completes without hand-not-connected errors', async () => {
    const session = 'hand-midturn-reconnect'
    const mintRes = await fetch(running.base + '/sessions/' + session + '/hands', {
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(mintRes.status, 200)
    const { token } = (await mintRes.json()) as { token: string }
    const wsUrl = running.base.replace(/^http:/, 'ws:') + '/sessions/' + session + '/hands/devbox'

    const connectHand = async (replyText: string, runtimeId: string) => {
      const ws = new WebSocket(wsUrl, ['bearer', token])
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true })
        ws.addEventListener('error', (error) => reject(error), { once: true })
      })
      let seenRequest!: () => void
      const gotRequest = new Promise<void>((resolve) => {
        seenRequest = resolve
      })
      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return
        const frame = JSON.parse(event.data) as {
          id?: number
          operation?: unknown
          type?: string
        }
        if (frame.type === 'request' && typeof frame.id === 'number') {
          const isExec =
            typeof frame.operation === 'object' &&
            frame.operation !== null &&
            ('Execute' in frame.operation || 'Wait' in frame.operation)
          ws.send(
            JSON.stringify({
              id: frame.id,
              result: {
                Ok: isExec ? { cell: null, output: replyText, success: true } : null,
              },
              type: 'reply',
            }),
          )
          if (isExec) seenRequest()
        }
      })
      ws.send(
        JSON.stringify({
          capabilities: [],
          definitions: [],
          name: 'devbox',
          runtime_id: runtimeId,
          tools_only: false,
          type: 'catalog',
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      return { gotRequest, ws }
    }

    const first = await connectHand('first-hand-ok', 'runtime-before-drop')
    const queued = await postTurn(
      running.base,
      session,
      {
        claude_orchestration: 'code_mode',
        hand: 'devbox',
        prompt: 'USE_EXEC_TWICE text("step")',
        request_id: 'hm1',
      },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    await first.gotRequest
    // Wait for tool call 1's reply to reach the worker and enter model call 2,
    // then drop the hand WS cleanly so the DO clears the old connection before tool call 2.
    await new Promise((resolve) => setTimeout(resolve, 100))
    first.ws.close(4001, 'deploy disconnect')
    // Wait long enough that tool call 2 enters waitForHand while no hand is attached.
    await new Promise((resolve) => setTimeout(resolve, 350))
    // Reconnect with a distinct runtime_id so the DO mints a brand-new connection ID.
    const second = await connectHand('second-hand-ok', 'runtime-after-drop')
    try {
      let report: Record<string, unknown> = {}
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const res = await fetch(running.base + '/sessions/' + session + '/turns/hm1', {
          headers: authHeaders,
        })
        Assert.equal(res.status, 200)
        report = (await res.json()) as Record<string, unknown>
        if (report.status === 'completed' || report.status === 'failed') break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      await second.gotRequest
      Assert.equal(report.status, 'completed', JSON.stringify(report))
      Assert.ok(JSON.stringify(report).includes('second-hand-ok'), JSON.stringify(report))
      Assert.ok(!JSON.stringify(report).includes('not connected'), JSON.stringify(report))
    } finally {
      second.ws.close(4001)
    }
  })

  test('GET /events preserves run.started route metadata both warm and after cold workerd restart', async () => {
    const session = 'run-config-cold-events'
    const turn = await postTurn(running.base, session, {
      prompt: 'verify run.started route metadata persistence',
      request_id: 'rc1',
    })
    Assert.equal(turn.status, 200, turn.body)
    Assert.ok(!turn.body.includes('event: error'), turn.body)

    const findRunStarted = async () => {
      const res = await fetch(running.base + '/sessions/' + session + '/events?after=0&limit=50', {
        headers: authHeaders,
      })
      Assert.equal(res.status, 200)
      const page = (await res.json()) as {
        events: Array<{
          event?: {
            event?: { payload?: Record<string, unknown>; type?: string }
            source?: string
          }
        }>
      }
      const hit = page.events.find(
        (entry) => entry.event?.source === 'agent' && entry.event?.event?.type === 'run.started',
      )
      return hit?.event?.event?.payload
    }

    const warmPayload = await findRunStarted()
    Assert.equal(warmPayload?.transport, 'messages_sse', JSON.stringify(warmPayload))
    Assert.equal(typeof warmPayload?.effort, 'string', JSON.stringify(warmPayload))
    Assert.ok(String(warmPayload?.effort).length > 0, JSON.stringify(warmPayload))
    Assert.equal(typeof warmPayload?.model, 'string', JSON.stringify(warmPayload))
    Assert.equal(typeof warmPayload?.orchestration, 'string', JSON.stringify(warmPayload))

    await stopWorkerd(running)
    running = await launchWorkerd(dir, Path.join(dir, 'config.capnp'))

    const coldPayload = await findRunStarted()
    Assert.equal(coldPayload?.transport, warmPayload?.transport, JSON.stringify(coldPayload))
    Assert.equal(coldPayload?.effort, warmPayload?.effort, JSON.stringify(coldPayload))
    Assert.equal(coldPayload?.model, warmPayload?.model, JSON.stringify(coldPayload))
    Assert.equal(
      coldPayload?.orchestration,
      warmPayload?.orchestration,
      JSON.stringify(coldPayload),
    )
  })

  test('A streamed warm turn whose lease another runner took is recorded on a fresh lease', async () => {
    // This isolate keeps a warm runtime after its request ends; another runner then leases the
    // session, so the next turn here meets a stale epoch when it writes. That turn must still
    // be recorded and reported, not end with an error after its reply streamed and be lost.
    const session = 'warm-lease-taken'
    const first = await postTurn(running.base, session, { prompt: 'before', request_id: 'wl1' })
    Assert.equal(first.status, 200)
    Assert.ok(first.body.includes('"type":"result"'), first.body)

    for (const requestId of ['wl2', 'wl3']) {
      const taken = await fetch(running.base + '/test/take-lease', {
        body: JSON.stringify({ session }),
        headers: authHeaders,
        method: 'POST',
      })
      Assert.deepEqual(await taken.json(), { kind: 'leased' })

      const turn = await postTurn(running.base, session, {
        prompt: 'after ' + requestId,
        request_id: requestId,
      })
      Assert.equal(turn.status, 200)
      Assert.ok(!turn.body.includes('event: error'), turn.body.slice(-600))
      Assert.match(turn.body, /"type":"result","request_id":"[^"]+","status":"completed"/)
      Assert.equal(turn.body.split('"type":"queued"').length - 1, 1, turn.body)
      const ids = [...turn.body.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
      Assert.ok(ids.length > 0, turn.body)
      for (let index = 1; index < ids.length; index++)
        Assert.ok(ids[index]! > ids[index - 1]!, 'event ids go backwards: ' + ids.join(' '))

      const requests = (await (
        await fetch(running.base + '/test/requests?session=' + session, { headers: authHeaders })
      ).json()) as { requests: { messages: { content: unknown; role: string }[] }[] }
      const calls = requests.requests.filter((request) => {
        const last = request.messages.findLast((message) => message.role !== 'system')
        return last?.role === 'user' && JSON.stringify(last.content).includes('after ' + requestId)
      })
      Assert.equal(calls.length, 1, 'model calls for ' + requestId + ': ' + calls.length)

      const read = await fetch(running.base + '/sessions/' + session + '/turns/' + requestId, {
        headers: authHeaders,
      })
      const report = (await read.json()) as { ok?: unknown; status?: string }
      Assert.equal(read.status, 200, JSON.stringify(report))
      Assert.ok(report.status === 'completed' || report.ok !== undefined, JSON.stringify(report))
    }
  })

  test('A streamed turn whose lease moves during its model call ends with a resumable error', async () => {
    const movedDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-moved-'))
    const worker = await startWorkerd(movedDir, { MODEL_DELAY_FIXED_MS: '400' })
    try {
      const session = 'lease-moved-mid-turn'
      const first = await postTurn(worker.base, session, { prompt: 'before', request_id: 'lm1' })
      Assert.equal(first.status, 200)

      const turn = postTurn(worker.base, session, { prompt: 'moved mid turn', request_id: 'lm2' })
      await new Promise((resolve) => setTimeout(resolve, 150))
      const taken = await fetch(worker.base + '/test/take-lease', {
        body: JSON.stringify({ session }),
        headers: authHeaders,
        method: 'POST',
      })
      Assert.deepEqual(await taken.json(), { kind: 'leased' })
      const moved = await turn

      Assert.equal(moved.status, 200)
      Assert.match(moved.body, /event: error\ndata: \{[^\n]*"code":"lease_moved"[^\n]*"status":409/)
      Assert.equal(moved.body.split('"type":"queued"').length - 1, 1, moved.body)
      const ids = [...moved.body.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))
      for (let index = 1; index < ids.length; index++)
        Assert.ok(ids[index]! > ids[index - 1]!, 'event ids go backwards: ' + ids.join(' '))
      const calls = async () =>
        (
          (await (
            await fetch(worker.base + '/test/requests?session=' + session, { headers: authHeaders })
          ).json()) as { requests: { messages: { content: unknown; role: string }[] }[] }
        ).requests.filter((request) =>
          JSON.stringify(
            request.messages.findLast((message) => message.role !== 'system')?.content,
          ).includes('moved mid turn'),
        ).length
      Assert.equal(await calls(), 1)

      const resumed = await postTurn(worker.base, session, {
        prompt: 'moved mid turn',
        request_id: 'lm2',
      })
      Assert.equal(resumed.status, 200)
      Assert.ok(!resumed.body.includes('event: error'), resumed.body.slice(-600))
      Assert.match(resumed.body, /"type":"result","request_id":"lm2","status":"completed"/)
      const read = await fetch(worker.base + '/sessions/' + session + '/turns/lm2', {
        headers: authHeaders,
      })
      Assert.equal(read.status, 200)
      Assert.equal(((await read.json()) as { status: string }).status, 'completed')
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(movedDir, { force: true, recursive: true })
    }
  })

  test('Lease fencing rejects every stale RPC when two runners race', async () => {
    const fenced = (await (
      await fetch(running.base + '/test/fence', {
        body: JSON.stringify({ session: 'fence-race' }),
        headers: authHeaders,
        method: 'POST',
      })
    ).json()) as {
      epoch_a: number
      epoch_b: number
      remote_sql_threw_stale: boolean
      stale_blob_get: string
      stale_blob_put: string
      stale_deliver: string
      stale_sql: string
      valid_blob_bytes: number[] | null
      valid_blob_put: string
    }

    Assert.ok(fenced.epoch_b > fenced.epoch_a)
    Assert.equal(fenced.stale_sql, 'stale')
    Assert.equal(fenced.stale_blob_put, 'stale')
    Assert.equal(fenced.stale_blob_get, 'stale')
    Assert.equal(fenced.stale_deliver, 'stale')
    Assert.equal(fenced.remote_sql_threw_stale, true)
    Assert.equal(fenced.valid_blob_put, 'stored')
    Assert.deepEqual(fenced.valid_blob_bytes, [4, 5, 6])
  })

  test('Cold workerd DO restart mid-hand-tool-call recovers Pi, Claude, and Codex after HOST_CRASHED and preserves pending resume IDs', async () => {
    const restartDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-restart-'))
    const modules = await bundleWorker(restartDir)
    const capnp = writeCapnp(restartDir, modules, { NO_WORKSPACE: '1' }, 'HandOnlySession')
    let worker = await launchWorkerd(restartDir, capnp)

    const fnDef = (name: string) => ({
      description: 'run bash',
      name,
      parameters: {
        properties: { command: { type: 'string' } },
        required: ['command'],
        type: 'object',
      },
      strict: false,
      type: 'function',
    })

    const cases: Array<{
      defs: unknown[]
      label: string
      preserveReply?: boolean
      turn: Record<string, unknown>
    }> = [
      {
        defs: [fnDef('bash')],
        label: 'pi-anthropic-crash',
        turn: {
          hand: 'slot',
          model: 'claude-haiku-5-5',
          prompt: 'USE_HAND_TOOL pi anthropic restart',
          provider: 'pi',
          request_id: 'r1',
        },
      },
      {
        defs: [fnDef('bash')],
        label: 'pi-openai-crash',
        turn: {
          hand: 'slot',
          model: 'gpt-6.1-sol',
          prompt: 'USE_HAND_TOOL pi openai restart',
          provider: 'pi',
          request_id: 'r1',
        },
      },
      {
        defs: [fnDef('Bash')],
        label: 'claude-direct-crash',
        turn: {
          claude_orchestration: 'direct',
          hand: 'slot',
          model: 'claude-haiku-5-5',
          prompt: 'USE_HAND_TOOL claude direct restart',
          provider: 'claude',
          request_id: 'r1',
        },
      },
      {
        defs: [],
        label: 'claude-codemode-crash',
        turn: {
          claude_orchestration: 'code_mode',
          hand: 'slot',
          model: 'claude-haiku-5-5',
          prompt: 'USE_EXEC_AFTER_CRASH text("claude-restart")',
          provider: 'claude',
          request_id: 'r1',
        },
      },
      {
        defs: [],
        label: 'codex-crash',
        turn: {
          codex_orchestration: 'code_mode',
          hand: 'slot',
          model: 'gpt-6.1-sol',
          prompt: 'USE_HAND_TOOL codex restart',
          provider: 'codex',
          request_id: 'r1',
        },
      },
      {
        defs: [],
        label: 'claude-codemode-retained-reply',
        preserveReply: true,
        turn: {
          claude_orchestration: 'code_mode',
          hand: 'slot',
          model: 'claude-haiku-5-5',
          prompt: 'USE_EXEC text("retained-check")',
          provider: 'claude',
          request_id: 'r1',
        },
      },
    ]

    try {
      for (const entry of cases) {
        const session = 'do-restart-' + entry.label
        const mintRes = await fetch(worker.base + '/sessions/' + session + '/hands', {
          headers: authHeaders,
          method: 'POST',
        })
        Assert.equal(mintRes.status, 200)
        const { token: handToken } = (await mintRes.json()) as { token: string }

        const connectHand = async (
          runtimeId: string,
          options: {
            onResume?: (pending: number[], ws: WebSocket) => void
            replyNew: boolean
          },
        ) => {
          const ws = new WebSocket(
            worker.base.replace(/^http:/, 'ws:') + '/sessions/' + session + '/hands/slot',
            ['bearer', handToken],
          )
          await new Promise<void>((resolve, reject) => {
            ws.addEventListener('open', () => resolve(), { once: true })
            ws.addEventListener('error', (error) => reject(error), { once: true })
          })
          let seenReq!: (id: number) => void
          const gotReq = new Promise<number>((resolve) => {
            seenReq = resolve
          })
          const resumeFrames: number[][] = []
          ws.addEventListener('message', (event) => {
            if (typeof event.data !== 'string') return
            const frame = JSON.parse(event.data) as {
              id?: number
              operation?: Record<string, unknown>
              pending?: number[]
              type?: string
            }
            if (frame.type === 'resume' && Array.isArray(frame.pending)) {
              resumeFrames.push(frame.pending)
              options.onResume?.(frame.pending, ws)
              return
            }
            if (frame.type === 'request' && typeof frame.id === 'number') {
              const op = frame.operation ?? {}
              const isCancel = 'Cancel' in op || 'CancelTurn' in op
              const isExec = 'Execute' in op || 'Wait' in op
              if (!isCancel) seenReq(frame.id)
              if (options.replyNew || isCancel) {
                ws.send(
                  JSON.stringify({
                    id: frame.id,
                    result: {
                      Ok: isCancel
                        ? null
                        : isExec
                          ? { cell: null, output: 'recovered-ok', success: true }
                          : { is_error: false, text: 'recovered-ok' },
                    },
                    type: 'reply',
                  }),
                )
              }
            }
          })
          ws.send(
            JSON.stringify({
              capabilities: [],
              definitions: entry.defs,
              name: 'slot',
              resumable: true,
              runtime_id: runtimeId,
              tools_only: false,
              type: 'catalog',
            }),
          )
          await new Promise((resolve) => setTimeout(resolve, 100))
          return { gotReq, resumeFrames, ws }
        }

        const first = await connectHand('rt-before-' + entry.label, { replyNew: false })
        const queued = await postTurn(worker.base, session, entry.turn, false)
        Assert.equal(queued.status, 202, entry.label + ': ' + queued.body)
        let timer: ReturnType<typeof setTimeout> | undefined
        const reqId = await Promise.race([
          first.gotReq,
          new Promise<number>((_, reject) => {
            timer = setTimeout(async () => {
              const t = await (
                await fetch(worker.base + '/sessions/' + session + '/turns/r1', {
                  headers: authHeaders,
                })
              ).text()
              const r = await (
                await fetch(worker.base + '/test/requests?session=' + session, {
                  headers: authHeaders,
                })
              ).text()
              reject(
                new Error(
                  entry.label +
                    ': timed out; turn=' +
                    t.slice(0, 200) +
                    ' reqsTail=' +
                    r.slice(-900),
                ),
              )
            }, 3000)
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        first.ws.close()

        // Cold DO restart mid-tool-call (simulates prod deploy or DO eviction).
        await stopWorkerd(worker)
        worker = await launchWorkerd(restartDir, capnp)

        let sawEmptyResumeWhilePending = false
        let replayed = false
        const second = await connectHand(
          entry.preserveReply ? 'rt-before-' + entry.label : 'rt-after-' + entry.label,
          {
            onResume: (pending, ws) => {
              if (!entry.preserveReply) return
              if (!replayed && !pending.includes(reqId)) {
                sawEmptyResumeWhilePending = true
                return
              }
              if (!replayed && pending.includes(reqId)) {
                // Delay replay slightly so SELF /recover opens RemoteClient before the reply lands,
                // verifying mergePendingResumeFrames does not clobber pending with [].
                setTimeout(() => {
                  if (sawEmptyResumeWhilePending || replayed) return
                  replayed = true
                  ws.send(
                    JSON.stringify({
                      id: reqId,
                      result: { Ok: { cell: null, output: 'retained-reply-ok', success: true } },
                      type: 'reply',
                    }),
                  )
                }, 250)
              }
            },
            replyNew: true,
          },
        )

        try {
          let report: Record<string, unknown> = {}
          const deadline = Date.now() + 15_000
          while (Date.now() < deadline) {
            const res = await fetch(worker.base + '/sessions/' + session + '/turns/r1', {
              headers: authHeaders,
            })
            Assert.equal(res.status, 200)
            report = (await res.json()) as Record<string, unknown>
            if (report.status === 'completed' || report.status === 'failed') break
            await new Promise((resolve) => setTimeout(resolve, 150))
          }
          if (report.status !== 'completed') {
            const reqsDbg = await (
              await fetch(worker.base + '/test/requests?session=' + session, {
                headers: authHeaders,
              })
            ).text()
            const evsDbg = await (
              await fetch(worker.base + '/sessions/' + session + '/events?after=0&limit=50', {
                headers: authHeaders,
              })
            ).text()
            Assert.equal(
              report.status,
              'completed',
              entry.label +
                ': report=' +
                JSON.stringify(report) +
                ' reqs=' +
                reqsDbg.slice(0, 800) +
                ' evs=' +
                evsDbg.slice(0, 1200) +
                ' log=' +
                worker.log().slice(-4000),
            )
          }
          const reqs = (await (
            await fetch(worker.base + '/test/requests?session=' + session, { headers: authHeaders })
          ).json()) as { requests: { messages: unknown[] }[] }
          Assert.ok(
            reqs.requests.length >= 1,
            entry.label + ': expected post-restart model request, got 0',
          )
          const serialized = JSON.stringify(reqs.requests)
          if (entry.preserveReply) {
            Assert.equal(
              sawEmptyResumeWhilePending,
              false,
              entry.label +
                ': RemoteClient overwrote pending resume IDs with []: ' +
                JSON.stringify(second.resumeFrames),
            )
            Assert.ok(
              serialized.includes('retained-reply-ok'),
              entry.label +
                ': expected retained reply in model request: ' +
                serialized.slice(0, 400),
            )
            Assert.ok(
              !serialized.includes('interrupted by a host crash'),
              entry.label + ': should not synthesize HOST_CRASHED when reply was retained',
            )
          } else {
            Assert.ok(
              serialized.includes('interrupted by a host crash'),
              entry.label +
                ': expected HOST_CRASHED result in post-restart model request: ' +
                serialized.slice(0, 400),
            )
          }
        } finally {
          second.ws.close()
        }
      }
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(restartDir, { force: true, recursive: true })
    }
  })

  test('Pinned-hand sessions (pi, claude direct, codex) never fire zero-tool model calls when hand is missing, and pi exposes read/bash/edit/write on slow attach and reconnect', async () => {
    const handDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-pinned-hand-'))
    const modules = await bundleWorker(handDir)
    const capnp = writeCapnp(handDir, modules, { NO_WORKSPACE: '1' }, 'HandOnlySession')
    const worker = await launchWorkerd(handDir, capnp)

    const fnDef = (name: string) => ({
      description: `${name} tool`,
      name,
      parameters: {
        properties: { command: { type: 'string' } },
        required: [],
        type: 'object',
      },
      strict: false,
      type: 'function',
    })

    const submitRaw = async (session: string, body: Record<string, unknown>) => {
      const response = await fetch(`${worker.base}/sessions/${encodeURIComponent(session)}/turns`, {
        body: JSON.stringify(body),
        headers: { ...authHeaders, 'content-type': 'application/json' },
        method: 'POST',
      })
      return { body: await response.text(), status: response.status }
    }

    const pollTurn = async (session: string, requestId: string, timeoutMs = 6_000) => {
      const deadline = Date.now() + timeoutMs
      let report: Record<string, unknown> = {}
      while (Date.now() < deadline) {
        const res = await fetch(`${worker.base}/sessions/${session}/turns/${requestId}`, {
          headers: authHeaders,
        })
        Assert.equal(res.status, 200)
        report = (await res.json()) as Record<string, unknown>
        if (report.status === 'completed' || report.status === 'failed') return report
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error(
        `timed out polling ${session}/${requestId}: ${JSON.stringify(report)} log=${worker.log().slice(-2000)}`,
      )
    }

    const connectPiHand = async (session: string, handToken: string, runtimeId: string) => {
      const ws = new WebSocket(
        `${worker.base.replace(/^http:/, 'ws:')}/sessions/${session}/hands/slot`,
        ['bearer', handToken],
      )
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true })
        ws.addEventListener('error', (error) => reject(error), { once: true })
      })
      ws.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return
        const frame = JSON.parse(event.data) as {
          id?: number
          operation?: Record<string, unknown>
          type?: string
        }
        if (frame.type === 'request' && typeof frame.id === 'number') {
          const op = frame.operation ?? {}
          const isCancel = 'Cancel' in op || 'CancelTurn' in op
          ws.send(
            JSON.stringify({
              id: frame.id,
              result: { Ok: isCancel ? null : { is_error: false, text: 'hand-ok' } },
              type: 'reply',
            }),
          )
        }
      })
      ws.send(
        JSON.stringify({
          capabilities: [],
          definitions: ['read', 'bash', 'edit', 'write'].map(fnDef),
          name: 'slot',
          resumable: true,
          runtime_id: runtimeId,
          tool_selection: true,
          tools_only: false,
          type: 'catalog',
        }),
      )
      return ws
    }

    try {
      // 1. Calling /warm before hand attaches must not block on remoteTimeoutMs or poison warm cache.
      const warmStarted = Date.now()
      const warmRes = await fetch(`${worker.base}/sessions/missing-hand-pi/warm`, {
        body: JSON.stringify({
          hand: 'slot',
          model: 'gpt-6.1-sol',
          prompt: '',
          provider: 'pi',
          request_id: '',
        }),
        headers: { ...authHeaders, 'content-type': 'application/json' },
        method: 'POST',
      })
      Assert.equal(warmRes.status, 204)
      Assert.ok(
        Date.now() - warmStarted < 1_500,
        'warm should skip remoteTimeoutMs wait when hand is absent',
      )

      // 2. Missing pinned hand must fail BEFORE any model call for pi, claude direct, and codex.
      const missingCases = [
        {
          session: 'missing-hand-pi',
          turn: {
            hand: 'slot',
            model: 'gpt-6.1-sol',
            prompt: 'prove theorem',
            provider: 'pi',
            request_id: 'm1',
          },
        },
        {
          session: 'missing-hand-claude-direct',
          turn: {
            claude_orchestration: 'direct',
            hand: 'slot',
            model: 'claude-haiku-5-5',
            prompt: 'prove theorem',
            provider: 'claude',
            request_id: 'm1',
          },
        },
        {
          session: 'missing-hand-codex',
          turn: {
            codex_orchestration: 'code_mode',
            hand: 'slot',
            model: 'gpt-6.1-sol',
            prompt: 'prove theorem',
            provider: 'codex',
            request_id: 'm1',
          },
        },
      ]
      for (const entry of missingCases) {
        const queued = await submitRaw(entry.session, entry.turn)
        Assert.equal(queued.status, 202, `${entry.session}: ${queued.body}`)
        const report = await pollTurn(entry.session, 'm1')
        Assert.equal(report.status, 'failed', `${entry.session}: ${JSON.stringify(report)}`)
        Assert.match(
          String(report.error ?? ''),
          /hand `slot` selected for this session is not connected/i,
        )
        const reqs = (await (
          await fetch(`${worker.base}/test/requests?session=${entry.session}`, {
            headers: authHeaders,
          })
        ).json()) as { requests: { tools: string[] }[] }
        Assert.equal(
          reqs.requests.length,
          0,
          `${entry.session}: must fire 0 model calls when pinned hand is missing, got ${JSON.stringify(reqs)}`,
        )
      }

      // 3. Slow attach + disconnect/reconnect for pi always exposes read, bash, edit, write cleanly.
      const session = 'pi-slow-attach-and-reconnect'
      const mintRes = await fetch(`${worker.base}/sessions/${session}/hands`, {
        headers: authHeaders,
        method: 'POST',
      })
      Assert.equal(mintRes.status, 200)
      const { token: handToken } = (await mintRes.json()) as { token: string }

      let firstWs: WebSocket | undefined
      const attachLater = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          connectPiHand(session, handToken, 'rt-pi-1')
            .then((ws) => {
              firstWs = ws
              resolve()
            })
            .catch(reject)
        }, 250)
      })
      const queued1 = await submitRaw(session, {
        hand: 'slot',
        model: 'gpt-6.1-sol',
        prompt: 'USE_HAND_TOOL first',
        provider: 'pi',
        request_id: 'p1',
      })
      await attachLater
      Assert.equal(queued1.status, 202, queued1.body)
      const report1 = await pollTurn(session, 'p1')
      Assert.equal(report1.status, 'completed', JSON.stringify(report1))
      const reqs1 = (await (
        await fetch(`${worker.base}/test/requests?session=${session}`, { headers: authHeaders })
      ).json()) as { requests: { tools: string[] }[] }
      Assert.ok(reqs1.requests.length >= 1)
      Assert.deepEqual([...reqs1.requests[0]!.tools].sort(), ['bash', 'edit', 'read', 'write'])

      // Reconnect hand and verify second turn also exposes read/bash/edit/write.
      firstWs?.close()
      await new Promise((resolve) => setTimeout(resolve, 150))
      const secondWs = await connectPiHand(session, handToken, 'rt-pi-2')
      await new Promise((resolve) => setTimeout(resolve, 150))
      try {
        const queued2 = await submitRaw(session, {
          hand: 'slot',
          model: 'gpt-6.1-sol',
          prompt: 'USE_HAND_TOOL second',
          provider: 'pi',
          request_id: 'p2',
        })
        Assert.equal(queued2.status, 202, queued2.body)
        const report2 = await pollTurn(session, 'p2')
        Assert.equal(report2.status, 'completed', JSON.stringify(report2))
        const reqs2 = (await (
          await fetch(`${worker.base}/test/requests?session=${session}`, { headers: authHeaders })
        ).json()) as { requests: { tools: string[] }[] }
        Assert.ok(reqs2.requests.length > reqs1.requests.length)
        const latest = reqs2.requests[reqs2.requests.length - 1]!
        Assert.deepEqual([...latest.tools].sort(), ['bash', 'edit', 'read', 'write'])
      } finally {
        secondWs.close()
      }
    } finally {
      await stopWorkerd(worker)
      Fs.rmSync(handDir, { force: true, recursive: true })
    }
  })
})
describe('Cloudflare WorkerRunner steer into a running turn', () => {
  let dir: string
  let running: RunningWorkerd | undefined

  before(() => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-steer-'))
  })

  after(async () => {
    if (running) await stopWorkerd(running)
    Fs.rmSync(dir, { force: true, recursive: true })
  })

  test('A steer answered "steered" while this runner drives the turn survives a kill right after', async () => {
    const session = 'steer-kill'
    running = await startWorkerd(dir, { MODEL_DELAY_FIXED_MS: '3000', SUBSCRIBED: '0' })
    // Without an event stream the turn is answered queued and driven in the background.
    const queued = await postTurn(
      running.base,
      session,
      { prompt: 'steer kill turn one', request_id: 'sk1' },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    for (const deadline = Date.now() + 10_000; ; ) {
      const requests = (await (
        await fetch(running.base + '/test/requests?session=' + session, { headers: authHeaders })
      ).json()) as { requests: unknown[] }
      if (requests.requests.length > 0) break
      Assert.ok(Date.now() < deadline, 'the turn never reached the model')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    const steered = await postTurn(
      running.base,
      session,
      { prompt: 'steer kill steer one', request_id: 'sk1s', steer: true },
      false,
    )
    Assert.equal(steered.status, 200, steered.body)
    Assert.ok(steered.body.includes('"steered"'), steered.body)
    await stopWorkerd(running)

    running = await launchWorkerd(
      dir,
      writeCapnp(dir, await bundleWorker(dir), { MODEL_DELAY_FIXED_MS: '0', SUBSCRIBED: '0' }),
    )
    const next = await postTurn(running.base, session, {
      prompt: 'steer kill turn two',
      request_id: 'sk2',
    })
    Assert.equal(next.status, 200, next.body)
    const requests = (await (
      await fetch(running.base + '/test/requests?session=' + session, { headers: authHeaders })
    ).json()) as { requests: { messages: unknown[] }[] }
    const last = JSON.stringify(requests.requests.at(-1)!.messages)
    const at = (text: string) => last.indexOf('"text":"' + text + '"')
    const count = (text: string) => last.split('"text":"' + text + '"').length - 1
    Assert.equal(count('steer kill turn one'), 1, last)
    Assert.equal(count('steer kill steer one'), 1, last)
    Assert.ok(at('steer kill turn one') < at('steer kill steer one'), last)
    Assert.ok(at('steer kill steer one') < at('steer kill turn two'), last)
  })
  test('A steer sent to a turn a kill cuts off reaches the model once, after that turn', async () => {
    const session = 'steer-kill-recorded'
    const requests = async () =>
      (
        (await (
          await fetch(running!.base + '/test/requests?session=' + session, { headers: authHeaders })
        ).json()) as { requests: { messages: unknown[] }[] }
      ).requests
    if (running) await stopWorkerd(running)
    running = await launchWorkerd(
      dir,
      writeCapnp(dir, await bundleWorker(dir), { MODEL_DELAY_FIXED_MS: '1500', SUBSCRIBED: '0' }),
    )
    const queued = await postTurn(
      running.base,
      session,
      { prompt: 'recorded steer turn one USE_TOOL', request_id: 'sr1' },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    for (const deadline = Date.now() + 10_000; (await requests()).length === 0; ) {
      Assert.ok(Date.now() < deadline, 'the turn never reached the model')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    const steered = await postTurn(
      running.base,
      session,
      { prompt: 'recorded steer one', request_id: 'sr1s', steer: true },
      false,
    )
    Assert.equal(steered.status, 200, steered.body)
    Assert.ok(steered.body.includes('"steered"'), steered.body)
    // The turn makes two model calls with a tool call between them. The steer reaches the
    // second; the kill lands in that model call, before the turn finishes and acks the steer.
    const carried = (body: { messages: unknown[] }) =>
      JSON.stringify(body.messages).includes('"text":"recorded steer one"')
    for (const deadline = Date.now() + 10_000; !(await requests()).some(carried); ) {
      Assert.ok(Date.now() < deadline, 'no model request carried the steer')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
    await stopWorkerd(running)

    running = await launchWorkerd(
      dir,
      writeCapnp(dir, await bundleWorker(dir), { MODEL_DELAY_FIXED_MS: '0', SUBSCRIBED: '0' }),
    )
    // Reading the killed turn wakes the session, which retries it.
    for (const deadline = Date.now() + 30_000; ; ) {
      const read = await fetch(running.base + '/sessions/' + session + '/turns/sr1', {
        headers: authHeaders,
      })
      if (((await read.json()) as { status?: string }).status === 'completed') break
      Assert.ok(Date.now() < deadline, 'the killed turn never finished')
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const next = await postTurn(running.base, session, {
      prompt: 'recorded steer turn two',
      request_id: 'sr2',
    })
    Assert.equal(next.status, 200, next.body)
    const bodies = (await requests()).map((request) => JSON.stringify(request.messages))
    const turn = '"text":"recorded steer turn one USE_TOOL"'
    const steer = '"text":"recorded steer one"'
    for (const body of bodies) {
      Assert.ok(body.split(steer).length <= 2, body)
      if (body.includes(steer))
        Assert.ok(body.includes(turn) && body.indexOf(turn) < body.indexOf(steer), body)
    }
    const last = bodies.at(-1)!
    Assert.equal(last.split(turn).length, 2, last)
    Assert.equal(last.split(steer).length, 2, last)
  })
  test('A turn queued behind a running turn survives a kill after the running turn writes', async () => {
    const session = 'admit-kill'
    const requested = async (count: number) => {
      for (const deadline = Date.now() + 15_000; ; ) {
        const requests = (await (
          await fetch(running!.base + '/test/requests?session=' + session, {
            headers: authHeaders,
          })
        ).json()) as { requests: unknown[] }
        if (requests.requests.length >= count) return
        Assert.ok(Date.now() < deadline, 'model request ' + count + ' never came')
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }
    if (running) await stopWorkerd(running)
    running = await launchWorkerd(
      dir,
      writeCapnp(dir, await bundleWorker(dir), { MODEL_DELAY_FIXED_MS: '1500', SUBSCRIBED: '0' }),
    )
    const first = await postTurn(
      running.base,
      session,
      { prompt: 'admit kill turn one USE_TOOL', request_id: 'ak1' },
      false,
    )
    Assert.equal(first.status, 202, first.body)
    await requested(1)
    const second = await postTurn(
      running.base,
      session,
      { prompt: 'admit kill turn two', request_id: 'ak2' },
      false,
    )
    Assert.equal(second.status, 202, second.body)
    // The first turn makes two model calls with a tool call between them; the kill lands in
    // the second turn's model call, after the first turn finished.
    await requested(3)
    await stopWorkerd(running)

    running = await launchWorkerd(
      dir,
      writeCapnp(dir, await bundleWorker(dir), { MODEL_DELAY_FIXED_MS: '0', SUBSCRIBED: '0' }),
    )
    const next = await postTurn(running.base, session, {
      prompt: 'admit kill turn three',
      request_id: 'ak3',
    })
    Assert.equal(next.status, 200, next.body)
    const requests = (await (
      await fetch(running.base + '/test/requests?session=' + session, { headers: authHeaders })
    ).json()) as { requests: { messages: unknown[] }[] }
    const last = JSON.stringify(requests.requests.at(-1)!.messages)
    const at = (text: string) => last.indexOf('"text":"' + text + '"')
    const count = (text: string) => last.split('"text":"' + text + '"').length - 1
    for (const text of [
      'admit kill turn one USE_TOOL',
      'admit kill turn two',
      'admit kill turn three',
    ])
      Assert.equal(count(text), 1, text + ' in ' + last)
    Assert.ok(at('admit kill turn one USE_TOOL') < at('admit kill turn two'), last)
    Assert.ok(at('admit kill turn two') < at('admit kill turn three'), last)
  })
})

describe('Cloudflare WorkerRunner remote children', () => {
  let dir: string
  let running: RunningWorkerd | undefined
  let server: Http.Server
  let log: Record<string, unknown>[] = []
  let logUrl: string

  before(async () => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-children-'))
    server = Http.createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        log.push(JSON.parse(body) as Record<string, unknown>)
        response.end('ok')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    logUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/log'
  })

  after(async () => {
    if (running) await stopWorkerd(running)
    await new Promise((resolve) => server.close(resolve))
    Fs.rmSync(dir, { force: true, recursive: true })
  })

  const launch = async (vars: Record<string, string> = {}) => {
    if (running) await stopWorkerd(running)
    running = await launchWorkerd(
      dir,
      writeCapnp(
        dir,
        await bundleWorker(dir),
        {
          CHILD_DELAY_MS: '1500',
          LOG_URL: logUrl,
          REMOTE_CHILDREN: '1',
          SUBSCRIBED: '0',
          ...vars,
        },
        'ChildrenSession',
      ),
    )
    return running
  }

  const until = async (what: string, ready: () => boolean, ms: number) => {
    for (const deadline = Date.now() + ms; !ready(); ) {
      Assert.ok(Date.now() < deadline, what)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  const models = (who: string, phase: string) =>
    log.filter((entry) => entry.kind === 'model' && entry.who === who && entry.phase === phase)

  const lookups = (key: string) =>
    log.filter((entry) => entry.kind === 'tool' && (entry.input as { key?: string }).key === key)

  const completed = async (session: string, requestId: string) => {
    for (const deadline = Date.now() + 10_000; ; ) {
      const turn = (await (
        await fetch(running!.base + '/sessions/' + session + '/turns/' + requestId, {
          headers: authHeaders,
        })
      ).json()) as { status?: string }
      if (turn.status === 'completed') return
      Assert.ok(Date.now() < deadline, requestId + ' is ' + turn.status)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  const ranOnce = () => {
    for (const k of [1, 2, 3]) {
      const who = 'child-' + k
      Assert.equal(models(who, 'lookup').length, 1, who + ' ran its turn again')
      Assert.equal(models(who, 'submit').length, 1, who + ' asked its model again')
      Assert.equal(lookups(who).length, 1, who + ' looked its key up again')
    }
    Assert.equal(models('root', 'spawn').length, 3)
  }

  test('A root gets each of three remote children results once, each child in its own session', async () => {
    const session = 'children-wait'
    log = []
    const worker = await launch()
    const turn = await postTurn(worker.base, session, {
      prompt: 'SPAWN3 the children',
      request_id: 'cw1',
    })
    Assert.equal(turn.status, 200, turn.body)
    Assert.ok(!turn.body.includes('event: error'), turn.body)
    await completed(session, 'cw1')

    ranOnce()
    const final = models('root', 'final')
    Assert.equal(final.length, 1)
    const last = String(final[0]!.messages)
    for (const k of [1, 2, 3]) Assert.equal(last.split('child-result-' + k).length - 1, 1, last)
    const opened = log.filter((entry) => entry.kind === 'child')
    Assert.equal(opened.length, 3)
    for (const k of [1, 2, 3]) {
      const id = String(
        opened.find((entry) =>
          (entry.turn as { prompt: string }).prompt.includes('child task ' + k),
        )!.session_id,
      )
      const name = encodeURIComponent(session + '/child/' + id)
      const inspect = (await (
        await fetch(worker.base + '/test/child-inspect?session=' + name, { headers: authHeaders })
      ).json()) as { metadata: Record<string, string>; tables: Record<string, number> }
      Assert.ok((inspect.tables.mws_gate ?? 0) > 0, JSON.stringify(inspect))
      Assert.equal(JSON.parse(inspect.metadata.child!).spec.session_id, id)
      Assert.ok(JSON.parse(inspect.metadata.child_turn!).prompt.includes('child task ' + k))
    }
  })

  test('After a kill while three remote children run, the root resumes on its alarm and runs no child turn or host call again', async () => {
    const session = 'children-kill'
    log = []
    let worker = await launch()
    const queued = await postTurn(
      worker.base,
      session,
      { prompt: 'SPAWN3 the children', request_id: 'ck1' },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    await until(
      'the three children never reached their submit call',
      () => [1, 2, 3].every((k) => models('child-' + k, 'submit').length > 0),
      20_000,
    )
    await stopWorkerd(worker)
    const killed = log.length

    worker = await launchWorkerd(dir, Path.join(dir, 'config.capnp'))
    running = worker
    await until(
      'the root never resumed on its alarm',
      () => log.slice(killed).some((entry) => entry.who === 'root'),
      10_000,
    )
    await new Promise((resolve) => setTimeout(resolve, 2500))
    ranOnce()
    Assert.ok(
      log
        .slice(killed)
        .every(
          (entry) =>
            entry.who === 'root' ||
            (entry.input as { key?: string } | undefined)?.key === 'root-poll',
        ),
    )
  })

  test('A child that finishes after its root runner was reset is stored in the root, whose alarm resumes it with the result', async (t) => {
    const session = 'children-reset'
    log = []
    const worker = await launch({
      CHILD_DELAY_MS: '0',
      CHILD_FINAL_DELAY_MS: '1000',
    })
    // The root polls with an external tool, so its spawn_agent result is durable before the reset.
    const queued = await postTurn(
      worker.base,
      session,
      { prompt: 'SPAWN1 EXTERNAL the child', request_id: 'cr1' },
      false,
    )
    Assert.equal(queued.status, 202, queued.body)
    await until(
      'the child never reached its final model call after the root polled',
      () => models('child-1', 'final').length > 0 && models('root', 'poll').length > 2,
      20_000,
    )
    // The root's next host tool call resets its runner: its drive is aborted and its runtime
    // evicted, while the child's drive keeps running.
    const armed = await fetch(worker.base + '/sessions/' + session + '/crash', {
      body: JSON.stringify({ after_ms: 0 }),
      headers: authHeaders,
      method: 'POST',
    })
    Assert.equal(armed.status, 200, await armed.text())
    await until(
      'the root never began with the child notice',
      () => log.some((entry) => entry.kind === 'notices'),
      20_000,
    )
    const done = log.filter((entry) => entry.kind === 'child-done')
    Assert.equal(done.length, 1, JSON.stringify(done))
    const notices = log.filter((entry) => entry.kind === 'notices')
    Assert.equal(notices.length, 1, JSON.stringify(notices))
    Assert.ok(log.indexOf(done[0]!) < log.indexOf(notices[0]!))
    const notice = (notices[0]!.notices as Lease.ChildNotice[])[0]!
    Assert.deepEqual(notice, done[0]!.notice as Lease.ChildNotice)
    Assert.equal(notice.turn.status, 'completed')
    Assert.ok(notice.request_id.endsWith(notice.session_id), JSON.stringify(notice))
    await until(
      'the root never resumed on its alarm',
      () => log.slice(log.indexOf(notices[0]!)).some((entry) => entry.who === 'root'),
      10_000,
    )
    Assert.equal(models('child-1', 'lookup').length, 1)
    Assert.equal(models('child-1', 'submit').length, 1)
    Assert.equal(models('child-1', 'final').length, 1)
    Assert.equal(lookups('child-1').length, 1)
    Assert.equal(models('root', 'spawn').length, 1)

    t.todo(
      'the resumed root reopens with an empty task tree: its history holds the spawn_agent result, ' +
        'but the SDK restores no remote child, so host.children.open/pending/run are never called ' +
        'and the stored notice is never taken',
    )
    await until(
      'the resumed root never got the child result',
      () => models('root', 'final').length > 0,
      10_000,
    )
    await completed(session, 'cr1')
    const final = models('root', 'final')
    Assert.equal(final.length, 1)
    const last = String(final[0]!.messages)
    Assert.equal(last.split('child-result-1').length - 1, 1, last)
    Assert.equal(models('child-1', 'submit').length, 1)
  })
})
