import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Esbuild from 'esbuild'

const app =
  "import { App } from 'nanocode-ts/cloudflare'\nexport default App.create({ authenticate: () => null })\n"

test('a Cloudflare app that passes no python module bundles no python.wasm', async () => {
  const modules: string[] = []
  await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*', 'node:*'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'neutral',
    plugins: [
      {
        name: 'wasm-modules',
        setup(build) {
          build.onResolve({ filter: /\.wasm$/ }, (args) => {
            modules.push(args.path)
            return { external: true, path: args.path }
          })
        },
      },
    ],
    stdin: { contents: app, loader: 'ts', resolveDir: import.meta.dirname },
    write: false,
  })

  assert.ok(
    modules.includes('nanocode-ts/nanocode_wasm.wasm'),
    'the bundle imports ' + modules.join(', '),
  )
  assert.deepEqual(
    modules.filter((module) => module.includes('python')),
    [],
  )
})

test('a script holding only the session objects bundles no wasm', async () => {
  const modules: string[] = []
  await Esbuild.build({
    bundle: true,
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*', 'node:*'],
    format: 'esm',
    logLevel: 'silent',
    platform: 'neutral',
    plugins: [
      {
        name: 'wasm-modules',
        setup(build) {
          build.onResolve({ filter: /\.wasm$/ }, (args) => {
            modules.push(args.path)
            return { external: true, path: args.path }
          })
        },
      },
    ],
    stdin: {
      contents:
        "import * as Objects from 'nanocode-ts/cloudflare/objects'\n" +
        'export const { AgentSession } = Objects.create({ runner: (env) => env.RUNNER })\n' +
        "export { HandRelay, McpListings, PlanVault, PublicLimit, RelayContainer, SessionPool } from 'nanocode-ts/cloudflare/objects'\n",
      loader: 'ts',
      resolveDir: import.meta.dirname,
    },
    write: false,
  })

  assert.deepEqual(modules, [])
})
