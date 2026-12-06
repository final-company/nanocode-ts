import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Bash, MemoryFileSystem, Node } from '../src/bash/index.ts'
import * as Journal from '../src/bash/internal/commands/journal.ts'

describe('sandboxless core fixes', () => {
  it('Journal.rollback(mark) restores files created before mark and deleted after mark', () => {
    const base = MemoryFileSystem.create({ maxFileBytes: 1024 * 1024 })
    const journal = Journal.create(base.sync!, { bytes: 1024 * 1024 })
    journal.files.mkdir('/tmp')
    const payload = new Uint8Array([1, 2, 3, 4, 5])
    journal.files.write('/tmp/body', payload)
    const mark = journal.mark()
    journal.files.remove('/tmp/body')
    assert.equal(journal.files.stat('/tmp/body'), null)
    journal.rollback(mark)
    assert.deepEqual(journal.files.read('/tmp/body'), payload)
    journal.rollback({ first: 0, changes: 0 })
    assert.equal(journal.files.stat('/tmp/body'), null)
  })

  it('allows Python file writes larger than maxMemoryBytes / 2 up to fs.maxFileBytes', async () => {
    const fs = MemoryFileSystem.create({ maxFileBytes: 128 * 1024 * 1024 })
    const sh = await Bash.create({
      fs,
      cwd: '/',
      limits: { maxMemoryBytes: 24 * 1024 * 1024 },
      python: { maxBytes: 128 * 1024 * 1024 },
    })
    // Write a 14 MiB file (exceeds 24 MiB / 2 = 12 MiB old cap) in 64 KiB chunks
    const py = [
      'chunk = bytes(64 * 1024)',
      'with open("/big.bin", "wb") as f:',
      '    for _ in range(14 * 16): f.write(chunk)',
    ].join('\n')
    await fs.write('/write_big.py', new TextEncoder().encode(py))
    const res = await sh.exec('python3 /write_big.py')
    assert.equal(res.exitCode, 0, res.stderr)
    const stat = await fs.stat('/big.bin')
    assert.equal(stat?.size, 14 * 1024 * 1024)
  })

  it('does not treat curl with python-requests User-Agent as a nested Python invocation', async () => {
    const fs = MemoryFileSystem.create({ maxFileBytes: 64 * 1024 * 1024 })
    await fs.mkdir('/tmp')
    let calls = 0
    const mockFetch: typeof fetch = async (_url, init) => {
      calls++
      return new Response(
        JSON.stringify({ ok: true, call: calls, body: String(init?.body ?? '') }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    const sh = await Bash.create({
      fs,
      cwd: '/',
      fetch: mockFetch,
      limits: { maxMemoryBytes: 64 * 1024 * 1024 },
      python: { maxBytes: 64 * 1024 * 1024, maxConcurrency: 1 },
    })
    const py = [
      'import os, subprocess',
      'for i in range(6):',
      '    p = f"/tmp/.py_http_body_{i}"',
      '    with open(p, "wb") as f:',
      '        f.write(f"payload-{i}".encode())',
      '    try:',
      '        r = subprocess.run(["curl", "-sS", "-X", "POST", "-H", "User-Agent: python-requests/2.32.4", "--data-binary", "@" + p, "https://example.test/api"], capture_output=True)',
      '        assert r.returncode == 0, f"call {i} failed: {r.stderr}"',
      '    finally:',
      '        os.remove(p)',
      'print("OK", i)',
    ].join('\n')
    await fs.write('/run_curl.py', new TextEncoder().encode(py))
    const res = await sh.exec('python3 /run_curl.py')
    assert.equal(res.exitCode, 0, res.stderr)
    assert.match(res.stdout, /OK 5/)
    assert.equal(calls, 6)
  })

  it('supports pip download --no-deps --no-binary :all: -d <dir>', async () => {
    const fs = MemoryFileSystem.create({ maxFileBytes: 16 * 1024 * 1024 })
    const sdistBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4])
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/pypi/demo-pkg/json')) {
        return new Response(
          JSON.stringify({
            info: { name: 'demo-pkg' },
            releases: {
              '1.2.3': [
                {
                  filename: 'demo_pkg-1.2.3-py3-none-any.whl',
                  packagetype: 'bdist_wheel',
                  size: 10,
                  url: 'https://files.example.test/demo_pkg-1.2.3-py3-none-any.whl',
                  yanked: false,
                },
                {
                  filename: 'demo-pkg-1.2.3.tar.gz',
                  packagetype: 'sdist',
                  size: sdistBytes.length,
                  url: 'https://files.example.test/demo-pkg-1.2.3.tar.gz',
                  yanked: false,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === 'https://files.example.test/demo-pkg-1.2.3.tar.gz') {
        return new Response(sdistBytes, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }
    const sh = await Bash.create({
      fs,
      cwd: '/',
      fetch: mockFetch,
      commands: Node.commands({ fetch: mockFetch }),
    })
    const res = await sh.exec('pip3 download demo-pkg --no-deps --no-binary :all: -d /tmp/dl -q')
    assert.equal(res.exitCode, 0, res.stderr)
    assert.deepEqual(await fs.read('/tmp/dl/demo-pkg-1.2.3.tar.gz'), sdistBytes)
  })
})
