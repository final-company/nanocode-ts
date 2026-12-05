import * as Assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import type { Readable } from 'node:stream'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'
import workerdModule from 'workerd'

// The session objects in one script with no runner wasm, the Worker and its runner in another:
// HTTP turns run on the Worker, and what the object would run itself (watch socket turns and
// warms, alarm recovery) reaches the Worker's SessionRunner over a service binding.

const here = Path.dirname(fileURLToPath(import.meta.url))
const root = Path.resolve(here, '..')
const workerd =
  typeof workerdModule === 'string'
    ? workerdModule
    : (workerdModule as unknown as { default: string }).default
const token = 'test-token'
const authHeaders = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }

async function bundle(dir: string, input: string, prefix: string): Promise<string[]> {
  const build = await rolldown({
    external: [/^cloudflare:/, /^node:/, /.wasm$/],
    input: Path.join(here, input),
    logLevel: 'silent',
    platform: 'neutral',
    resolve: { conditionNames: ['workerd', 'worker', 'import', 'default'] },
  })
  const { output } = await build.generate({ format: 'esm' })
  await build.close()
  const modules: string[] = []
  const wasm = new Set<string>()
  const out = Path.join(dir, prefix)
  Fs.mkdirSync(out, { recursive: true })
  for (const chunk of output) {
    if (chunk.type !== 'chunk') continue
    Fs.writeFileSync(Path.join(out, chunk.fileName), chunk.code)
    const entry =
      '(name = ' +
      JSON.stringify(chunk.fileName) +
      ', esModule = embed ' +
      JSON.stringify(prefix + '/' + chunk.fileName) +
      ')'
    if (chunk.isEntry) modules.unshift(entry)
    else modules.push(entry)
    for (const imported of [...chunk.imports, ...chunk.dynamicImports])
      if (imported.endsWith('.wasm')) wasm.add(imported)
  }
  for (const specifier of wasm) {
    if (specifier.endsWith('/python.wasm') || specifier.endsWith('/psh.wasm')) continue
    Fs.copyFileSync(
      Path.join(root, 'dist', Path.basename(specifier)),
      Path.join(out, Path.basename(specifier)),
    )
    modules.push(
      '(name = ' +
        JSON.stringify(specifier) +
        ', wasm = embed ' +
        JSON.stringify(prefix + '/' + Path.basename(specifier)) +
        ')',
    )
  }
  return modules
}

const vars: Record<string, string> = {
  ACCESS_TOKEN: token,
  EVENT_COALESCE_MS: '50',
  EVENT_PAGE_SIZE: '128',
  EVENT_STREAM_KEEPALIVE_MS: '5000',
  EVENT_TAIL_BYTES: '4194304',
  MODEL_AUTH: 'api_key',
  MODEL_DELAY_FIXED_MS: '0',
  MODEL_SOCKET_LINGER_MS: '30000',
  RECOVERY_BACKOFF_MS: '3600000',
  RECOVERY_DELAY_MS: '300',
  REMOTE_MAX_FRAME_BYTES: '1048576',
  REMOTE_TIMEOUT_MS: '30000',
  RUNTIME_MEMORY_BUDGET_BYTES: '67108864',
  SUBSCRIBED: '0',
}

function text(extra: Record<string, string>): string[] {
  return Object.entries({ ...vars, ...extra }).map(
    ([name, value]) =>
      '    (name = ' + JSON.stringify(name) + ', text = ' + JSON.stringify(value) + '),',
  )
}

async function configure(dir: string, extra: Record<string, string> = {}): Promise<string> {
  const main = await bundle(dir, 'cloudflare-objects-main.worker.ts', 'main')
  const objects = await bundle(dir, 'cloudflare-objects.worker.ts', 'objects')
  Assert.ok(!objects.some((module) => module.includes('wasm =')), objects.join('\n'))
  const storage = Path.join(dir, 'storage')
  Fs.mkdirSync(storage, { recursive: true })
  const file = Path.join(dir, 'config.capnp')
  Fs.writeFileSync(
    file,
    [
      'using Workerd = import "/workerd/workerd.capnp";',
      'const config :Workerd.Config = (',
      '  services = [',
      '    (name = "main", worker = .main),',
      '    (name = "objects", worker = .objects),',
      '    (name = "storage", disk = (path = ' + JSON.stringify(storage) + ', writable = true)),',
      '    (name = "internet", network = (allow = ["local", "private", "public"])),',
      '  ],',
      '  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")],',
      ');',
      'const main :Workerd.Worker = (',
      '  modules = [' + main.join(', ') + '],',
      '  compatibilityDate = "2026-10-16",',
      '  bindings = [',
      '    (name = "SESSIONS", durableObjectNamespace = (className = "AgentSession", serviceName = "objects")),',
      ...text(extra),
      '  ],',
      '  globalOutbound = "internet",',
      ');',
      'const objects :Workerd.Worker = (',
      '  modules = [' + objects.join(', ') + '],',
      '  compatibilityDate = "2026-10-16",',
      '  bindings = [',
      '    (name = "RUNNER", service = (name = "main", entrypoint = "SessionRunner")),',
      ...text(extra),
      '  ],',
      '  durableObjectNamespaces = [',
      '    (className = "AgentSession", uniqueKey = "nc-objects-test-session", enableSql = true),',
      '  ],',
      '  durableObjectStorage = (localDisk = "storage"),',
      '  globalOutbound = "internet",',
      ');',
      '',
    ].join('\n'),
  )
  return file
}

type Running = { base: string; log: () => string; proc: ChildProcess }

async function launch(dir: string, file: string): Promise<Running> {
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
        try {
          const parsed = JSON.parse(line) as { event?: string; port?: number; socket?: string }
          if (parsed.event === 'listen' && parsed.socket === 'http' && parsed.port)
            resolve('http://127.0.0.1:' + parsed.port)
        } catch {}
      }
    })
    proc.once('exit', (code) => reject(new Error('workerd exited ' + code + '\n' + log)))
  })
  return { base, log: () => log, proc }
}

async function stop(running: Running): Promise<void> {
  if (running.proc.exitCode !== null || running.proc.signalCode !== null) return
  const exited = new Promise((resolve) => running.proc.once('exit', resolve))
  running.proc.kill('SIGKILL')
  await exited
}

function turn(base: string, session: string, body: Record<string, unknown>, sse = true) {
  return fetch(base + '/sessions/' + session + '/turns', {
    body: JSON.stringify({
      claude_orchestration: 'direct',
      model: 'claude-haiku-5-5',
      provider: 'claude',
      ...body,
    }),
    headers: sse ? { ...authHeaders, accept: 'text/event-stream' } : authHeaders,
    method: 'POST',
  })
}

async function report(base: string, session: string, requestId: string) {
  const response = await fetch(base + '/sessions/' + session + '/turns/' + requestId, {
    headers: authHeaders,
  })
  return { body: (await response.json()) as { status?: string }, status: response.status }
}

function socket(base: string, session: string): Promise<WebSocket> {
  const ws = new WebSocket(base.replace(/^http:/, 'ws:') + '/sessions/' + session + '/socket', [
    'bearer',
    token,
  ])
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(ws), { once: true })
    ws.addEventListener('error', (event) => reject(event), { once: true })
  })
}

function reply(ws: WebSocket, type: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const listen = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return
      const message = JSON.parse(event.data) as Record<string, unknown>
      if (message.type !== type) return
      ws.removeEventListener('message', listen)
      resolve(message)
    }
    ws.addEventListener('message', listen)
  })
}

describe('Cloudflare session objects in their own script', () => {
  let dir: string
  let running: Running

  before(async () => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-objects-'))
    running = await launch(dir, await configure(dir))
  })

  after(async () => {
    await stop(running)
    Fs.rmSync(dir, { force: true, recursive: true })
  })

  test('HTTP turns run on the Worker against objects in the other script', async () => {
    for (const k of [1, 2]) {
      const response = await turn(running.base, 'split-http', {
        prompt: 'split turn ' + k,
        request_id: 'h' + k,
      })
      const body = await response.text()
      Assert.equal(response.status, 200, body)
      Assert.ok(!body.includes('event: error'), body)
    }
    const read = await report(running.base, 'split-http', 'h2')
    Assert.equal(read.status, 200)
    Assert.equal(read.body.status, 'completed', JSON.stringify(read.body))
  })

  test('A watch socket turn, warm and cancel go to the Worker over the binding', async () => {
    const ws = await socket(running.base, 'split-socket')
    const answered = reply(ws, 'turn')
    ws.send(
      JSON.stringify({
        claude_orchestration: 'direct',
        model: 'claude-haiku-5-5',
        prompt: 'socket turn',
        provider: 'claude',
        request_id: 'w1',
        type: 'turn',
      }),
    )
    const answer = await answered
    Assert.equal(answer.status, 200, JSON.stringify(answer))
    const warmed = reply(ws, 'warm')
    ws.send(JSON.stringify({ type: 'warm' }))
    const warm = await warmed
    Assert.ok(!('error' in warm), JSON.stringify(warm))
    const cancelled = reply(ws, 'cancel')
    ws.send(JSON.stringify({ request_id: 'w1', type: 'cancel' }))
    Assert.ok(typeof (await cancelled).status === 'number')
    ws.close()
    Assert.equal((await report(running.base, 'split-socket', 'w1')).body.status, 'completed')
  })

  test('A turn killed with the Worker resumes on the object alarm through the binding', async () => {
    const killDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-objects-kill-'))
    const requests = async (base: string) =>
      (
        (await (
          await fetch(base + '/test/requests?session=split-alarm', { headers: authHeaders })
        ).json()) as { requests: unknown[] }
      ).requests.length
    let worker = await launch(killDir, await configure(killDir, { MODEL_DELAY_FIXED_MS: '3000' }))
    try {
      const queued = await turn(
        worker.base,
        'split-alarm',
        { prompt: 'killed turn', request_id: 'k1' },
        false,
      )
      Assert.equal(queued.status, 202, await queued.text())
      for (const deadline = Date.now() + 10_000; (await requests(worker.base)) === 0; ) {
        Assert.ok(Date.now() < deadline, 'the turn never reached the model')
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      await stop(worker)
      worker = await launch(killDir, await configure(killDir))
      let status: string | undefined
      for (let attempt = 0; attempt < 100 && status !== 'completed'; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        status = (await report(worker.base, 'split-alarm', 'k1')).body.status
      }
      Assert.equal(status, 'completed', worker.log())
      Assert.ok((await requests(worker.base)) > 0, 'the restarted Worker never ran the turn')
    } finally {
      await stop(worker)
      Fs.rmSync(killDir, { force: true, recursive: true })
    }
  })
})
