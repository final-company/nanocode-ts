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

// python3 on a second Worker over Workers RPC: the caller passes its spawn as a function stub, and
// the commands the script starts with subprocess or os.system run back in the caller's shell (psh),
// on its workspace.

const here = Path.dirname(fileURLToPath(import.meta.url))
const root = Path.resolve(here, '..')
const workerd =
  typeof workerdModule === 'string'
    ? workerdModule
    : (workerdModule as unknown as { default: string }).default
const ready =
  Fs.existsSync(Path.join(root, 'dist/python.wasm')) &&
  Fs.existsSync(Path.join(root, 'dist/python.data')) &&
  Fs.existsSync(Path.join(root, 'dist/psh.wasm'))

async function bundle(dir: string, input: string, prefix: string): Promise<string[]> {
  const build = await rolldown({
    external: [/^cloudflare:/, /^node:/, /\.wasm$/, /\.data$/],
    input: Path.join(here, input),
    logLevel: 'silent',
    platform: 'neutral',
    resolve: { conditionNames: ['workerd', 'worker', 'import', 'default'] },
  })
  const { output } = await build.generate({ format: 'esm' })
  await build.close()
  const modules: string[] = []
  const assets = new Set<string>()
  const out = Path.join(dir, prefix)
  Fs.mkdirSync(out, { recursive: true })
  for (const chunk of output) {
    if (chunk.type !== 'chunk') continue
    // workerd module names can't climb out with '..': import the assets by their file names
    const code = chunk.code.replace(
      /(["'])(?:\.\.?\/)+(?:dist\/)?([\w-]+\.(?:wasm|data))\1/g,
      '$1$2$1',
    )
    Fs.writeFileSync(Path.join(out, chunk.fileName), code)
    const entry =
      '(name = ' +
      JSON.stringify(chunk.fileName) +
      ', esModule = embed ' +
      JSON.stringify(prefix + '/' + chunk.fileName) +
      ')'
    if (chunk.isEntry) modules.unshift(entry)
    else modules.push(entry)
    for (const imported of [...chunk.imports, ...chunk.dynamicImports])
      if (/\.(wasm|data)$/.test(imported)) assets.add(Path.basename(imported))
  }
  for (const specifier of assets) {
    const name = Path.basename(specifier)
    Fs.copyFileSync(Path.join(root, 'dist', name), Path.join(out, name))
    modules.push(
      '(name = ' +
        JSON.stringify(specifier) +
        ', ' +
        (name.endsWith('.wasm') ? 'wasm' : 'data') +
        ' = embed ' +
        JSON.stringify(prefix + '/' + name) +
        ')',
    )
  }
  return modules
}

let dir = ''
let child: ChildProcess | undefined
let base = ''

async function run(command: string, files: Record<string, string> = {}) {
  const response = await fetch(base, { body: JSON.stringify({ command, files }), method: 'POST' })
  Assert.equal(response.status, 200, await response.clone().text())
  return (await response.json()) as {
    exitCode: number
    files: Record<string, string | null>
    ms: number
    stderr: string
    stdout: string
  }
}

describe('PythonSci over Workers RPC with a subprocess callback', { skip: !ready }, () => {
  before(async () => {
    dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'nc-sci-rpc-'))
    const caller = await bundle(dir, 'python-sci-subprocess-caller.worker.ts', 'caller')
    const python = await bundle(dir, 'python-sci-subprocess-python.worker.ts', 'python')
    Assert.ok(!caller.some((module) => module.includes('python.wasm')), caller.join('\n'))
    const file = Path.join(dir, 'config.capnp')
    Fs.writeFileSync(
      file,
      [
        'using Workerd = import "/workerd/workerd.capnp";',
        'const config :Workerd.Config = (',
        '  services = [(name = "caller", worker = .caller), (name = "python", worker = .python)],',
        '  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "caller")],',
        ');',
        'const caller :Workerd.Worker = (',
        '  modules = [' + caller.join(', ') + '],',
        '  compatibilityDate = "2026-10-16",',
        '  bindings = [(name = "PYTHON", service = (name = "python", entrypoint = "Python"))],',
        ');',
        'const python :Workerd.Worker = (',
        '  modules = [' + python.join(', ') + '],',
        '  compatibilityDate = "2026-10-16",',
        ');',
        '',
      ].join('\n'),
    )
    child = spawn(workerd, ['serve', file, '--control-fd=3', '--experimental'], {
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    })
    let logs = ''
    child.stdout!.on('data', (chunk) => (logs += chunk))
    child.stderr!.on('data', (chunk) => (logs += chunk))
    const control = child.stdio[3] as Readable
    base = await new Promise<string>((resolve, reject) => {
      let buffered = ''
      const timer = setTimeout(() => reject(new Error('workerd did not listen: ' + logs)), 60_000)
      control.on('data', (chunk) => {
        buffered += chunk
        for (const line of buffered.split('\n')) {
          try {
            const event = JSON.parse(line) as { event?: string; port?: number }
            if (event.event === 'listen' && event.port) {
              clearTimeout(timer)
              resolve('http://127.0.0.1:' + event.port + '/')
            }
          } catch {}
        }
      })
      child!.once('exit', (code) => reject(new Error('workerd exited ' + code + ': ' + logs)))
    })
  })

  after(() => {
    child?.kill('SIGKILL')
    if (dir) Fs.rmSync(dir, { force: true, recursive: true })
  })

  test('subprocess and os.system run in the caller on its workspace', async () => {
    const ran = await run(
      "python3 - <<'PY'\n" +
        'import os, subprocess\n' +
        "open('in.txt', 'w').write('from python\\n')\n" +
        "r = subprocess.run(['sh', '-c', 'cat in.txt; mainonly; echo from shell > made.txt'], capture_output=True, text=True)\n" +
        "print('child:', r.stdout.strip().replace('\\n', ' | '), r.returncode)\n" +
        "print('read:', open('made.txt').read().strip())\n" +
        "print('system:', os.system('test -f made.txt'))\n" +
        'PY',
    )
    Assert.equal(ran.exitCode, 0, ran.stderr)
    Assert.equal(
      ran.stdout,
      'child: from python | ran in the calling Worker 0\nread: from shell\nsystem: 0\n',
    )
    Assert.equal(ran.files['in.txt'], 'from python\n')
    Assert.equal(ran.files['made.txt'], 'from shell\n')
  })

  test('latency: python3 alone and with one subprocess, first and warm', async () => {
    const timings: Record<string, number[]> = { plain: [], subprocess: [] }
    for (let i = 0; i < 6; i++) {
      timings.plain!.push((await run('python3 -c "print(1)"')).ms)
      timings.subprocess!.push(
        (await run("python3 -c \"import subprocess; subprocess.run(['echo', 'x'], check=True)\""))
          .ms,
      )
    }
    if (process.env.SCI_TIMINGS) console.log(JSON.stringify(timings))
    Assert.ok(timings.subprocess!.every((ms) => ms > 0))
  })
})
