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
})
