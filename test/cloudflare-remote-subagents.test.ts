import * as Assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import * as Fs from 'node:fs'
import * as Os from 'node:os'
import * as Path from 'node:path'
import type { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'
import workerdModule from 'workerd'

const here = Path.dirname(fileURLToPath(import.meta.url))
const root = Path.resolve(here, '..')
const workerd =
  typeof workerdModule === 'string'
    ? workerdModule
    : (workerdModule as unknown as { default: string }).default
const token = 'test-token'
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }

type Running = { base: string; log: () => string; proc: ChildProcess }
type Agent = { agent_id: number; status: { output?: unknown; state: string }; task: string }

async function bundle(dir: string): Promise<string[]> {
  const build = await rolldown({
    external: [/^cloudflare:/, /^node:/, /.wasm$/],
    input: Path.join(here, 'cloudflare-remote-subagents.worker.ts'),
    logLevel: 'silent',
    platform: 'neutral',
    resolve: { conditionNames: ['workerd', 'worker', 'import', 'default'] },
  })
  const { output } = await build.generate({ format: 'esm' })
  await build.close()
  const modules: string[] = []
  const wasm = new Set<string>()
  for (const chunk of output) {
    if (chunk.type !== 'chunk') continue
    Fs.writeFileSync(Path.join(dir, chunk.fileName), chunk.code)
    const name = JSON.stringify(chunk.fileName)
    const entry = '(name = ' + name + ', esModule = embed ' + name + ')'
    if (chunk.isEntry) modules.unshift(entry)
    else modules.push(entry)
    for (const imported of [...chunk.imports, ...chunk.dynamicImports])
      if (imported.endsWith('.wasm')) wasm.add(imported)
  }
  for (const specifier of wasm) {
    if (specifier.endsWith('/python.wasm') || specifier.endsWith('/psh.wasm')) continue
    const file = Path.basename(specifier)
    Fs.copyFileSync(Path.join(root, 'dist', file), Path.join(dir, file))
    modules.push(
      '(name = ' + JSON.stringify(specifier) + ', wasm = embed ' + JSON.stringify(file) + ')',
    )
  }
  return modules
}

function configure(dir: string, modules: readonly string[], vars: Record<string, string>): string {
  const storage = Path.join(dir, 'storage')
  Fs.mkdirSync(storage, { recursive: true })
  const all: Record<string, string> = {
    ACCESS_TOKEN: token,
    EVENT_COALESCE_MS: '50',
    EVENT_PAGE_SIZE: '128',
    EVENT_STREAM_KEEPALIVE_MS: '5000',
    EVENT_TAIL_BYTES: '4194304',
    MODEL_AUTH: 'api_key',
    MODEL_SOCKET_LINGER_MS: '30000',
    RECOVERY_BACKOFF_MS: '3600000',
    RECOVERY_DELAY_MS: '200',
    REMOTE_MAX_FRAME_BYTES: '1048576',
    REMOTE_TIMEOUT_MS: '30000',
    RUNTIME_MEMORY_BUDGET_BYTES: '67108864',
    ...vars,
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
      '    (name = "SESSIONS", durableObjectNamespace = "AgentSession"),',
      ...Object.entries(all).map(
        ([name, value]) =>
          '    (name = ' + JSON.stringify(name) + ', text = ' + JSON.stringify(value) + '),',
      ),
      '  ],',
      '  durableObjectNamespaces = [',
      '    (className = "AgentSession", uniqueKey = "nc-remote-subagents-test", enableSql = true),',
      '  ],',
      '  durableObjectStorage = (localDisk = "storage"),',
      '  globalOutbound = "internet",',
      ');',
      '',
    ].join('\n'),
  )
  return file
}

async function launch(dir: string, file: string): Promise<Running> {
  const proc = spawn(workerd, ['serve', file, '--experimental', '--control-fd=3'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout!.on('data', (chunk) => (log = (log + chunk).slice(-20_000)))
  proc.stderr!.on('data', (chunk) => (log = (log + chunk).slice(-20_000)))
  const base = await new Promise<string>((resolve, reject) => {
    let buffered = ''
    ;(proc.stdio[3] as Readable).on('data', (chunk) => {
      buffered += chunk
      for (const line of buffered.split('\n')) {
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
  return { base, log: () => log, proc }
}

async function kill(running: Running): Promise<void> {
  if (running.proc.exitCode !== null || running.proc.signalCode !== null) return
  const exited = new Promise((resolve) => running.proc.once('exit', resolve))
  running.proc.kill('SIGKILL')
  await exited
}

async function turn(
  base: string,
  session: string,
  prompt: string,
  log: () => string,
): Promise<string> {
  const response = await fetch(base + '/sessions/' + session + '/turns', {
    body: JSON.stringify({
      claude_orchestration: 'direct',
      model: 'claude-haiku-5-5',
      prompt,
      provider: 'claude',
      request_id: 'turn-' + session,
    }),
    headers: { ...headers, accept: 'text/event-stream' },
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text().catch((error: unknown) => {
    throw new Error(String(error) + '\n' + log())
  })
  Assert.equal(response.status, 200, text + '\n' + log())
  return text
}

async function agents(base: string, session: string): Promise<Agent[]> {
  const response = await fetch(base + '/sessions/' + session + '/subagents', {
    headers,
    signal: AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  Assert.equal(response.status, 200, text)
  return (JSON.parse(text) as { agents?: Agent[] }).agents ?? []
}

async function until(
  base: string,
  session: string,
  done: (listed: Agent[]) => boolean,
  log: () => string,
): Promise<Agent[]> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const listed = await agents(base, session)
    if (done(listed)) return listed
    if (Date.now() > deadline)
      throw new Error('subagents never settled: ' + JSON.stringify(listed) + '\n' + log())
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const completed = (count: number) => (listed: Agent[]) =>
  listed.length === count && listed.every((agent) => agent.status.state === 'completed')

const summary = (listed: Agent[]) =>
  listed
    .map((agent) => agent.agent_id + ' ' + agent.task + ' ' + JSON.stringify(agent.status))
    .sort()

describe('Cloudflare remote subagents across a restart', () => {
  test('a remote-children root lists its completed children after a restart', async () => {
    const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-cf-remote-'))
    try {
      const file = configure(dir, await bundle(dir), {})
      let running = await launch(dir, file)
      try {
        await turn(running.base, 'swarm-a', 'SWARM 3', running.log)
        const before = await until(running.base, 'swarm-a', completed(3), running.log)
        await kill(running)
        running = await launch(dir, file)
        const after = await agents(running.base, 'swarm-a')
        Assert.deepEqual(summary(after), summary(before), running.log())
      } finally {
        await kill(running)
      }
    } finally {
      Fs.rmSync(dir, { force: true, recursive: true })
    }
  })
})
