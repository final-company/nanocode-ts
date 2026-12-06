import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Bash, MemoryFileSystem, Node } from '../src/bash/index.ts'
import * as JsToolchain from '../src/bash/internal/JsToolchain.ts'

async function createEnv(
  files: Record<string, string>,
  cwd = '/project',
  customRunNode?: JsToolchain.ToolchainDeps['runNode'],
) {
  const fs = MemoryFileSystem.create({ files })
  const runNode: JsToolchain.ToolchainDeps['runNode'] =
    customRunNode ?? ((ctx, args) => Node.run({ ...ctx, args }))
  const bash = await Bash.create({
    fs,
    cwd,
    commands: {
      ...Node.commands(),
      ...JsToolchain.commands({ runNode }),
    },
  })
  return { bash, fs }
}

describe('corepack', () => {
  test('--version, enable, prepare, and delegation to pnpm/yarn', async () => {
    const { bash } = await createEnv({
      '/project/package.json': JSON.stringify({
        name: 'demo',
        scripts: { hello: 'echo "from-corepack"' },
      }),
    })

    const v = await bash.exec('corepack --version')
    assert.equal(v.exitCode, 0)
    assert.equal(v.stdout.trim(), '0.31.0')

    assert.equal((await bash.exec('corepack enable')).exitCode, 0)
    assert.equal((await bash.exec('corepack prepare pnpm@9.15.4 --activate')).exitCode, 0)

    const p = await bash.exec('corepack pnpm run hello')
    assert.equal(p.exitCode, 0)
    assert.equal(p.stdout.trim(), 'from-corepack')

    const y = await bash.exec('corepack yarn --version')
    assert.equal(y.exitCode, 0)
    assert.match(y.stdout.trim(), /^\d+\.\d+\.\d+$/)
  })
})

describe('npm / pnpm / yarn', () => {
  test('versions and install behavior with and without node_modules', async () => {
    const { bash, fs } = await createEnv({
      '/project/package.json': JSON.stringify({ name: 'app' }),
    })

    for (const pm of ['npm', 'pnpm', 'yarn']) {
      const ver = await bash.exec(`${pm} --version`)
      assert.equal(ver.exitCode, 0)
      assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/)

      const vShort = await bash.exec(`${pm} -v`)
      assert.equal(vShort.exitCode, 0)
      assert.equal(vShort.stdout, ver.stdout)
    }

    // Without node_modules and without offline/frozen flag -> clear error
    const failInstall = await bash.exec('npm install')
    assert.notEqual(failInstall.exitCode, 0)
    assert.match(failInstall.stderr, /node_modules|network/i)

    // With --offline or --frozen-lockfile -> exits 0
    assert.equal((await bash.exec('pnpm install --frozen-lockfile')).exitCode, 0)
    assert.equal((await bash.exec('npm ci --offline')).exitCode, 0)

    // With pre-materialized node_modules -> exits 0
    await fs.mkdir('/project/node_modules')
    assert.equal((await bash.exec('npm i')).exitCode, 0)
    assert.equal((await bash.exec('pnpm add lodash')).exitCode, 0)
    assert.equal((await bash.exec('yarn install')).exitCode, 0)
  })

  test('scripts, extra args, and node_modules/.bin on PATH', async () => {
    const { bash } = await createEnv({
      '/project/package.json': JSON.stringify({
        name: 'app',
        scripts: {
          test: 'echo "testing"',
          build: 'echo "building" && echo "$PATH"',
          greet: 'echo "hi"',
        },
      }),
      '/project/node_modules/.bin/mytool':
        '#!/usr/bin/env node\nconsole.log("mytool:" + process.argv.slice(2).join(","))\n',
    })

    const r1 = await bash.exec('npm run greet -- world')
    assert.equal(r1.exitCode, 0)
    assert.equal(r1.stdout.trim(), 'hi world')

    const r2 = await bash.exec('pnpm test -- --watch=false')
    assert.equal(r2.exitCode, 0)
    assert.equal(r2.stdout.trim(), 'testing --watch=false')

    const r3 = await bash.exec('yarn build')
    assert.equal(r3.exitCode, 0)
    assert.match(r3.stdout, /\/project\/node_modules\/\.bin/)

    const r4 = await bash.exec('pnpm exec mytool a b')
    assert.equal(r4.exitCode, 0)
    assert.equal(r4.stdout.trim(), 'mytool:a,b')

    const r5 = await bash.exec('npm exec -- echo hello-exec')
    assert.equal(r5.exitCode, 0)
    assert.equal(r5.stdout.trim(), 'hello-exec')
  })

  test('workspace filtering for pnpm (-F/--filter), npm (-w/--workspace), and yarn workspace', async () => {
    const { bash } = await createEnv({
      '/project/pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      '/project/package.json': JSON.stringify({
        name: 'monorepo',
        workspaces: ['packages/*'],
      }),
      '/project/packages/web/package.json': JSON.stringify({
        name: '@acme/web',
        scripts: {
          build: 'pwd && echo "web-build" && echo "$PATH"',
          info: 'echo "pkg=web"',
        },
      }),
      '/project/packages/api/package.json': JSON.stringify({
        name: '@acme/api',
        scripts: {
          test: 'pwd && echo "api-test"',
        },
      }),
    })

    const p1 = await bash.exec('pnpm --filter @acme/web build')
    assert.equal(p1.exitCode, 0, p1.stderr)
    assert.match(p1.stdout, /\/project\/packages\/web/)
    assert.match(p1.stdout, /web-build/)
    assert.match(
      p1.stdout,
      /\/project\/packages\/web\/node_modules\/\.bin:\/project\/node_modules\/\.bin/,
    )

    const p2 = await bash.exec('pnpm -F api test')
    assert.equal(p2.exitCode, 0, p2.stderr)
    assert.match(p2.stdout, /\/project\/packages\/api/)
    assert.match(p2.stdout, /api-test/)

    const n1 = await bash.exec('npm -w @acme/web run info')
    assert.equal(n1.exitCode, 0, n1.stderr)
    assert.equal(n1.stdout.trim(), 'pkg=web')

    const n2 = await bash.exec('npm --workspace api test')
    assert.equal(n2.exitCode, 0, n2.stderr)
    assert.match(n2.stdout, /api-test/)

    const y1 = await bash.exec('yarn workspace @acme/web info')
    assert.equal(y1.exitCode, 0, y1.stderr)
    assert.equal(y1.stdout.trim(), 'pkg=web')

    const missing = await bash.exec('pnpm --filter nonexistent build')
    assert.notEqual(missing.exitCode, 0)
    assert.match(missing.stderr, /workspace package not found/i)
  })
})

describe('bunx and tsx', () => {
  test('bunx strips -y/--yes and runs local .bin or registered command', async () => {
    const { bash } = await createEnv({
      '/project/node_modules/.bin/hello-bin':
        '#!/usr/bin/env node\nconsole.log("bin:" + process.argv.slice(2).join("-"))\n',
    })

    const r1 = await bash.exec('bunx -y hello-bin foo bar')
    assert.equal(r1.exitCode, 0, r1.stderr)
    assert.equal(r1.stdout.trim(), 'bin:foo-bar')

    const r2 = await bash.exec('bunx --yes echo from-bunx')
    assert.equal(r2.exitCode, 0, r2.stderr)
    assert.equal(r2.stdout.trim(), 'from-bunx')
  })

  test('tsx delegates directly to deps.runNode', async () => {
    const calls: string[][] = []
    const { bash } = await createEnv(
      {
        '/project/script.ts': 'const x: number = 40 + 2; console.log("ans=" + x)\n',
      },
      '/project',
      async (ctx, args) => {
        calls.push(args)
        return Node.run({ ...ctx, args })
      },
    )

    const res = await bash.exec('tsx script.ts --flag')
    assert.equal(res.exitCode, 0, res.stderr)
    assert.equal(res.stdout.trim(), 'ans=42')
    assert.deepEqual(calls, [['script.ts', '--flag']])
  })
})

describe('junit-to-ctrf', () => {
  test('--version and XML -> CTRF 1.0.0 conversion with --use-suite-name', async () => {
    const junitXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites>',
      '  <testsuite name="MathSuite" tests="4" failures="1" errors="1" skipped="1" timestamp="2026-01-01T00:00:00Z">',
      '    <testcase name="adds numbers" classname="math" time="0.015" />',
      '    <testcase name="divides by zero" classname="math" time="0.025">',
      '      <failure message="Expected Infinity" type="AssertionError"><![CDATA[Error: Expected Infinity\n  at math.test.ts:10]]></failure>',
      '    </testcase>',
      '    <testcase name="throws boom" classname="math" time="0.010">',
      '      <error message="Boom &amp; crash">ReferenceError: boom</error>',
      '    </testcase>',
      '    <testcase name="pending feature" classname="math" time="0">',
      '      <skipped message="not ready" />',
      '    </testcase>',
      '  </testsuite>',
      '</testsuites>',
    ].join('\n')

    const { bash } = await createEnv({
      '/project/reports/junit.xml': junitXml,
    })

    const ver = await bash.exec('junit-to-ctrf --version')
    assert.equal(ver.exitCode, 0)
    assert.equal(ver.stdout.trim(), '0.0.14')

    const conv = await bash.exec(
      'junit-to-ctrf reports/junit.xml -o out/ctrf.json -t vitest --use-suite-name',
    )
    assert.equal(conv.exitCode, 0, conv.stderr)

    const report = JSON.parse(await bash.readFile('/project/out/ctrf.json'))
    assert.equal(report.reportFormat, 'CTRF')
    assert.equal(report.specVersion, '1.0.0')
    assert.equal(report.results.tool.name, 'vitest')
    assert.equal(report.results.summary.tests, 4)
    assert.equal(report.results.summary.passed, 1)
    assert.equal(report.results.summary.failed, 2)
    assert.equal(report.results.summary.skipped, 1)
    assert.equal(report.results.tests[0].name, 'MathSuite: adds numbers')
    assert.equal(report.results.tests[0].status, 'passed')
    assert.equal(report.results.tests[0].duration, 15)
    assert.equal(report.results.tests[1].status, 'failed')
    assert.equal(report.results.tests[1].message, 'Expected Infinity')
    assert.match(report.results.tests[1].trace, /math\.test\.ts:10/)
    assert.equal(report.results.tests[2].status, 'failed')
    assert.equal(report.results.tests[2].message, 'Boom & crash')
    assert.equal(report.results.tests[3].status, 'skipped')
    assert.equal(report.results.tests[3].message, 'not ready')
  })
})

describe('tsc', () => {
  test('--version, fallback --noEmit syntax check, and real tsc delegation', async () => {
    const { bash } = await createEnv({
      '/project/tsconfig.json':
        '// comment\n{\n  "compilerOptions": { "strict": true, "noEmit": true },\n  "include": ["src"],\n}\n',
      '/project/src/good.ts':
        'export function add(a: number, b: number): number { return a + b }\n',
    })

    const ver = await bash.exec('tsc --version')
    assert.equal(ver.exitCode, 0)
    assert.match(ver.stdout, /5\.8\.3/)

    const ok = await bash.exec('tsc --noEmit')
    assert.equal(ok.exitCode, 0, ok.stderr)

    // Introduce a syntax error
    await bash.writeFile('/project/src/bad.ts', 'export function broken( { return }\n')
    const bad = await bash.exec('tsc --noEmit')
    assert.equal(bad.exitCode, 2)
    assert.match(bad.stderr, /bad\.ts/)

    // When node_modules/typescript/bin/tsc exists, delegates to runNode
    const delegated: string[][] = []
    const env2 = await createEnv(
      {
        '/project/node_modules/typescript/bin/tsc':
          'console.log("real-tsc:" + process.argv.slice(2).join(" "))\n',
      },
      '/project',
      async (ctx, args) => {
        delegated.push(args)
        return Node.run({ ...ctx, args })
      },
    )
    const r = await env2.bash.exec('tsc --noEmit -p tsconfig.json')
    assert.equal(r.exitCode, 0, r.stderr)
    assert.equal(r.stdout.trim(), 'real-tsc:--noEmit -p tsconfig.json')
    assert.equal(delegated[0]?.[0], '/project/node_modules/typescript/bin/tsc')
  })
})

describe('vite', () => {
  test('--version and vite build bundles TS + CSS into dist/', async () => {
    const { bash } = await createEnv({
      '/project/index.html': [
        '<!DOCTYPE html>',
        '<html>',
        '<head><title>App</title></head>',
        '<body>',
        '  <div id="app"></div>',
        '  <script type="module" src="/src/main.ts"></script>',
        '</body>',
        '</html>',
      ].join('\n'),
      '/project/src/style.css': 'body { color: #111; }\n',
      '/project/src/helper.ts':
        'export function greet(name: string): string { return "Hello " + name }\n',
      '/project/src/main.ts': [
        "import './style.css'",
        "import { greet } from './helper'",
        'const msg: string = greet("Vite")',
        'console.log(msg)',
      ].join('\n'),
      '/project/public/robots.txt': 'User-agent: *\n',
    })

    const ver = await bash.exec('vite --version')
    assert.equal(ver.exitCode, 0)
    assert.match(ver.stdout, /5\.4\.0/)

    const res = await bash.exec('vite build')
    assert.equal(res.exitCode, 0, res.stderr)

    const outHtml = await bash.readFile('/project/dist/index.html')
    assert.match(outHtml, /src="\/assets\/index\.js"/)
    assert.match(outHtml, /href="\/assets\/index\.css"/)

    const outJs = await bash.readFile('/project/dist/assets/index.js')
    assert.match(outJs, /function greet\(name\s*\)/)
    const runBundle = await bash.exec('node dist/assets/index.js')
    assert.equal(runBundle.exitCode, 0, runBundle.stderr)
    assert.equal(runBundle.stdout.trim(), 'Hello Vite')
    assert.match(outJs, /greet\("Vite"\)/)

    const outCss = await bash.readFile('/project/dist/assets/index.css')
    assert.match(outCss, /color: #111/)

    const robots = await bash.readFile('/project/dist/robots.txt')
    assert.equal(robots, 'User-agent: *\n')
  })
})
