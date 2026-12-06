import assert from 'node:assert/strict'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { describe, test } from 'node:test'
import { Bash, MemoryFileSystem, PythonSci } from '../src/bash/index.ts'
import type { Spawn } from '../src/bash/Python.ts'

const wasm = await Fs.readFile(Path.resolve('dist/python.wasm')).catch(() => undefined)
const image = await Fs.readFile(Path.resolve('dist/python.data')).catch(() => undefined)
const module = wasm && (await WebAssembly.compile(new Uint8Array(wasm)))
const data = image && new Uint8Array(image)

async function shell(options: { calls?: { script: string }[]; spawn?: boolean } = {}) {
  const fs = MemoryFileSystem.create()
  await fs.mkdir('/app')
  const bash = await Bash.create({
    commands: {
      mainonly: async (ctx) => {
        ctx.stdout.write('ran in the calling shell\n')
        return 0
      },
    },
    cwd: '/app',
    fs,
    python: {
      module: false,
      sci: {
        mode: 'all',
        ...PythonSci.rpc({
          run: (request, spawn) =>
            PythonSci.run(request, {
              data: () => data!,
              module: module!,
              spawn:
                options.spawn === false || !spawn
                  ? undefined
                  : ((async (call) => {
                      options.calls?.push(call)
                      return spawn(call)
                    }) satisfies Spawn),
            }),
        }),
      },
    },
  })
  return { bash, fs }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

describe('PythonSci subprocess callback', { skip: !module || !data }, () => {
  test('subprocess.run sees the files the script wrote and the script sees the files the command wrote', async () => {
    const calls: { script: string }[] = []
    const { bash, fs } = await shell({ calls })
    const res = await bash.exec(
      "python3 - <<'PY'\n" +
        'import subprocess\n' +
        "open('in.txt', 'w').write('from python\\n')\n" +
        "r = subprocess.run(['sh', '-c', 'cat in.txt; echo from shell > made.txt; mkdir -p out/deep'], capture_output=True, text=True)\n" +
        "print('child:', r.stdout.strip(), r.returncode)\n" +
        "print('read:', open('made.txt').read().strip())\n" +
        "import os\nprint('dir:', os.path.isdir('out/deep'))\n" +
        'PY',
    )
    assert.equal(res.exitCode, 0, res.stderr)
    assert.equal(res.stdout, 'child: from python 0\nread: from shell\ndir: True\n')
    assert.equal(calls.length, 1)
    assert.equal(text(await fs.read('/app/in.txt')), 'from python\n')
    assert.equal(text(await fs.read('/app/made.txt')), 'from shell\n')
    assert.equal((await fs.stat('/app/out/deep'))?.kind, 'directory')
  })

  test('os.system and a command only the calling shell has run there', async () => {
    const { bash } = await shell()
    const res = await bash.exec(
      "python3 -c \"import os, subprocess; code = os.system('echo hi from system'); print('code', code); print(subprocess.check_output(['mainonly'], text=True).strip())\"",
    )
    assert.equal(res.exitCode, 0, res.stderr)
    assert.match(res.stdout, /hi from system/)
    assert.match(res.stdout, /code 0/)
    assert.match(res.stdout, /ran in the calling shell/)
  })

  test('a file the command deletes is gone for the script and the workspace', async () => {
    const { bash, fs } = await shell()
    await fs.write('/app/old.txt', new TextEncoder().encode('old\n'))
    const res = await bash.exec(
      "python3 -c \"import os, subprocess; open('tmp.txt', 'w').write('x'); subprocess.run(['rm', 'old.txt', 'tmp.txt'], check=True); print(os.path.exists('old.txt'), os.path.exists('tmp.txt'))\"",
    )
    assert.equal(res.exitCode, 0, res.stderr)
    assert.equal(res.stdout, 'False False\n')
    assert.equal(await fs.stat('/app/old.txt'), null)
    assert.equal(await fs.stat('/app/tmp.txt'), null)
  })

  test("without a callback, commands run in the Python service's own shell, which lacks the caller's", async () => {
    const { bash } = await shell({ spawn: false })
    const res = await bash.exec('python3 -c "import subprocess; subprocess.run([\'mainonly\'])"')
    assert.notEqual(res.exitCode, 0)
  })

  test('nested python through timeout/env/shell-flags/shebang does not deadlock with maxConcurrency=1', async () => {
    const { bash, fs } = await shell()
    await fs.write(
      '/app/shebang_tool.py',
      new TextEncoder().encode('#!/usr/bin/env python3\nprint("from-shebang")\n'),
    )
    await fs.chmod?.('/app/shebang_tool.py', 0o755)
    const driver =
      [
        'import subprocess',
        'r1 = subprocess.run(["/bin/sh", "-c", "python3 -c \'print(11)\'"], capture_output=True, text=True, timeout=10)',
        'r2 = subprocess.run(["/usr/bin/env", "FOO=bar", "python3", "-c", "import os; print(os.environ[\'FOO\'])"], capture_output=True, text=True)',
        'r3 = subprocess.run(["bash", "-lc", "python3 -c \'print(33)\'"], capture_output=True, text=True)',
        'r4 = subprocess.run(["/app/shebang_tool.py"], capture_output=True, text=True, timeout=10)',
        'r5 = subprocess.run(["/usr/local/bin/python3", "-c", "print(44)"], capture_output=True, text=True)',
        'print(r1.returncode, r1.stdout.strip(), r2.returncode, r2.stdout.strip(), r3.returncode, r3.stdout.strip(), r4.returncode, r4.stdout.strip(), r5.returncode, r5.stdout.strip())',
      ].join('\n') + '\n'
    await fs.write('/app/driver.py', new TextEncoder().encode(driver))
    const res = await bash.exec('python3 /app/driver.py', { timeoutMs: 15000 })
    assert.equal(res.exitCode, 0, res.stderr)
    assert.equal(res.stdout, '0 11 0 bar 0 33 0 from-shebang 0 44\n')
  })

  test('queued PythonSci.run cancels cleanly while waiting on maxConcurrency=1 without poisoning the slot', async () => {
    let releaseBlocker!: () => void
    let notifyStarted!: () => void
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })
    const unblock = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })
    const baseRequest = (code: string, timeMs = 15000) => ({
      argv: ['-c', code],
      cwd: '/app',
      env: {},
      files: [] as [string, Uint8Array][],
      memory: 128 * 1024 * 1024,
      stdin: new Uint8Array(),
      timeMs,
    })

    const holder = PythonSci.run(
      baseRequest('import subprocess; subprocess.run(["mainonly"]); print("holder-done")'),
      {
        data: () => data!,
        maxConcurrency: 1,
        module: module!,
        spawn: async () => {
          notifyStarted()
          await unblock
          return { files: [], status: 0, stderr: new Uint8Array(), stdout: new Uint8Array() }
        },
      },
    )

    await started
    const ac = new AbortController()
    const t0 = Date.now()
    const cancelled = PythonSci.run(
      baseRequest('print("should-never-run")', 15000),
      { data: () => data!, maxConcurrency: 1, module: module! },
      ac.signal,
    )
    setTimeout(() => ac.abort(new Error('caller cancelled')), 50)
    const cancelledResult = await cancelled
    const cancelMs = Date.now() - t0
    assert.equal(cancelledResult.stdout, '')
    assert.notEqual(cancelledResult.status, 0)
    assert.ok(cancelMs < 2000, 'expected prompt cancel, took ' + cancelMs + 'ms')

    const t1 = Date.now()
    const timedOut = await PythonSci.run(baseRequest('print("should-never-run-timeout")', 80), {
      data: () => data!,
      maxConcurrency: 1,
      module: module!,
    })
    const timeoutMs = Date.now() - t1
    assert.equal(timedOut.stdout, '')
    assert.notEqual(timedOut.status, 0)
    assert.ok(timeoutMs < 2000, 'expected prompt timeout cancel, took ' + timeoutMs + 'ms')

    releaseBlocker()
    const holderResult = await holder
    assert.equal(holderResult.status, 0, holderResult.stderr)
    assert.equal(holderResult.stdout, 'holder-done\n')

    const next = await PythonSci.run(baseRequest('print("after-ok")'), {
      data: () => data!,
      maxConcurrency: 1,
      module: module!,
    })
    assert.equal(next.status, 0, next.stderr)
    assert.equal(next.stdout, 'after-ok\n')
  })
})
