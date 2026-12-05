import { Bash, MemoryFileSystem, PythonSci } from '../src/bash/index.ts'
import psh from '../dist/psh.wasm'

type Env = { PYTHON: PythonSci.Service; REMOTE?: string }

// Runs one bash command in a fresh workspace whose python3 runs on the PYTHON service, and returns
// its output, the workspace files, and how long it took.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { command, files = {} } = (await request.json()) as {
      command: string
      files?: Record<string, string>
    }
    const fs = MemoryFileSystem.create()
    await fs.mkdir('/app')
    for (const [path, body] of Object.entries(files))
      await fs.write(path, new TextEncoder().encode(body))
    const bash = await Bash.create({
      commands: {
        mainonly: async (ctx) => {
          ctx.stdout.write('ran in the calling Worker\n')
          return 0
        },
      },
      cwd: '/app',
      fs,
      psh,
      python: { module: false, sci: { mode: 'all', ...PythonSci.rpc(env.PYTHON) } },
    })
    const started = performance.now()
    const ran = await bash.exec(command)
    const ms = performance.now() - started
    const out: Record<string, string | null> = {}
    for (const name of await fs.list('/app')) {
      const stat = await fs.stat('/app/' + name)
      out[name] =
        stat?.kind === 'file' ? new TextDecoder().decode(await fs.read('/app/' + name)) : null
    }
    return Response.json({
      exitCode: ran.exitCode,
      files: out,
      ms,
      stderr: ran.stderr,
      stdout: ran.stdout,
    })
  },
}
