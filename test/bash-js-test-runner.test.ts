import assert from 'node:assert/strict'
import test from 'node:test'
import { Bash, MemoryFileSystem, Node, Sqlite, VirtualNet } from '../src/bash/index.ts'

test('vitest/jest/mocha runner + JUnit XML + CTRF JSON + mocks + fake timers + TS .js fallback + VirtualNet + node:sqlite', async () => {
  const fs = MemoryFileSystem.create({
    files: {
      '/app/package.json': JSON.stringify({
        name: 'demo',
        type: 'module',
        scripts: { test: 'vitest run --reporter=junit --outputFile=/app/junit.xml' },
      }),
      '/app/node_modules/pkg-wild/package.json': JSON.stringify({
        name: 'pkg-wild',
        exports: { './*': { import: './dist/*.js' } },
      }),
      '/app/node_modules/pkg-wild/dist/math.js': 'export const add = (a, b) => a + b;\n',
      '/app/src/calc.ts': 'export function mul(a: number, b: number): number { return a * b }\n',
      '/app/test/calc.test.ts': [
        "import { describe, it, expect, vi } from 'vitest'",
        "import { add } from 'pkg-wild/math'",
        "import { mul } from '../src/calc.js'",
        "describe('math', () => {",
        "  it('adds and multiplies', () => {",
        '    expect(add(2, 3)).toBe(5)',
        '    expect(mul(4, 5)).toBe(20)',
        '  })',
        "  it('mocks and fake timers', () => {",
        '    vi.useFakeTimers()',
        '    const fn = vi.fn((x: number) => x + 1)',
        '    setTimeout(() => fn(9), 100)',
        '    vi.advanceTimersByTime(100)',
        '    expect(fn).toHaveBeenCalledWith(9)',
        '    expect(fn).toHaveReturnedWith(10)',
        '    vi.useRealTimers()',
        '  })',
        '})',
      ].join('\n'),
    },
  })

  const vnet = VirtualNet.create()
  const sqliteDriver = await Sqlite.loadDriver()
  const bash = await Bash.create({
    commands: Node.commands({ sqlite: sqliteDriver, virtualNet: vnet }),
    cwd: '/app',
    fs,
    virtualNet: vnet,
  })

  // 1. npm test -> vitest run -> JUnit XML -> junit-to-ctrf
  const res = await bash.exec(
    'npm test && junit-to-ctrf /app/junit.xml -o /app/ctrf.json -t vitest --use-suite-name',
  )
  assert.equal(res.exitCode, 0, res.stderr + res.stdout)
  const ctrf = JSON.parse(await bash.readFile('/app/ctrf.json'))
  assert.equal(ctrf.results.summary.passed, 2)
  assert.equal(ctrf.results.summary.failed, 0)

  // 2. jest CTRF reporter
  const jres = await bash.exec('npx jest test/calc.test.ts --reporters=jest-ctrf-json-reporter')
  assert.equal(jres.exitCode, 0, jres.stderr + jres.stdout)
  const jctrf = JSON.parse(await bash.readFile('/app/ctrf/ctrf-report.json'))
  assert.equal(jctrf.results.summary.passed, 2)

  // 3. node --test --test-reporter=junit --test-reporter-destination=...
  await bash.writeFile(
    '/app/test/native.test.ts',
    "import { describe, it } from 'node:test'; import assert from 'node:assert/strict'; describe('native', () => { it('works', () => { assert.equal(1 + 1, 2) }) });\n",
  )
  const nres = await bash.exec(
    'node --experimental-transform-types --test --test-reporter=junit --test-reporter-destination=/app/node-junit.xml test/native.test.ts',
  )
  assert.equal(nres.exitCode, 0, nres.stderr + nres.stdout)
  const nxml = await bash.readFile('/app/node-junit.xml')
  assert.match(nxml, /<testcase[^>]+name="native &gt; works"/)

  // 4. VirtualNet + curl routing
  vnet.listen({
    host: 'event-feed',
    port: 8080,
    persistent: true,
    handler: () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }),
  })
  const cres = await bash.exec('curl -s http://event-feed:8080/health')
  assert.equal(cres.exitCode, 0, cres.stderr)
  assert.equal(cres.stdout.trim(), '{"ok":true}')

  // 5. node:sqlite DatabaseSync inside Node.ts
  const sres = await bash.exec(
    "node -e \"const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('/app/demo.db'); db.exec('CREATE TABLE t(x INT); INSERT INTO t VALUES (42);'); console.log(db.prepare('SELECT x FROM t').get().x); db.close();\"",
  )
  assert.equal(sres.exitCode, 0, sres.stderr)
  assert.equal(sres.stdout.trim(), '42')
})
