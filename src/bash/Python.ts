import type { FileSystem } from './FileSystem.ts'

export type Options = {
  unavailable?: string
  maxBytes?: number
  module?: false | WebAssembly.Module | (() => Promise<WebAssembly.Module>)
  // python.data, the memory image python.wasm starts from (gzip or not), or a function that loads it once
  // per isolate; by default Node reads nanocode-ts/python.data beside python.wasm.
  data?: Data
  cpuMs?: number
  stepsPerMs?: number
  maxConcurrency?: number | undefined
  maxRetainBytes?: number | undefined
  // Where scripts that import polars run. python.wasm leaves polars out (it would grow from 29 MB to
  // 64 MB), so a host that wants it supplies a second interpreter: a script whose source imports one of
  // sci.modules (polars by default) goes there, and so does one the main interpreter stops with
  // ModuleNotFoundError for one of them. Without sci such a script fails with an error naming polars.
  packages?: readonly Package[] | undefined
  sci?: Sci
  // Where python3 runs every command a script starts with subprocess or os.system, in place of this
  // shell's commands. PythonSci.run sets it to send those commands back to the shell that called it.
  subprocess?: Subprocess
}

export type Subprocess = (request: {
  cwd: string
  env: Record<string, string>
  fs: FileSystem
  script: string
  signal: AbortSignal
  stdin: Uint8Array
}) => Promise<{ status: number; stderr: Uint8Array; stdout: Uint8Array }>

export type Package = {
  aliases?: readonly string[] | undefined
  files: Record<string, string>
  name: string
  summary: string
  version: string
}

export type Data =
  | Uint8Array
  | ArrayBuffer
  | Promise<Uint8Array | ArrayBuffer>
  | (() => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer | undefined> | undefined)

type Loads = WebAssembly.Module | (() => Promise<WebAssembly.Module>)

// The polars python.wasm in this process, on the same files as python3 (Node and Vercel: PythonSci.local),
// or a runner elsewhere that is sent the files the script can read and returns the files it wrote
// (Cloudflare: a python-sci Worker behind a service binding, PythonSci.remote).
export type Sci = (
  | { module: Loads; data: Data; run?: undefined }
  | {
      // spawn runs a command the script starts in the calling shell, on its workspace; a runner that
      // ignores it runs those commands in its own shell, which has only its builtins and files.
      run(request: SciRequest, signal: AbortSignal, spawn?: Spawn): Promise<SciResult>
      module?: undefined
    }
) & {
  mode?: 'all' | 'imports'
  modules?: readonly string[]
  // The most bytes of files a remote run is sent, maxMemoryBytes by default: the files named on the
  // command line or quoted as absolute paths in the code, then the working directory, then site-packages.
  sendBytes?: number
}

export type SciRequest = {
  argv: readonly string[]
  cpuMs?: number | undefined
  cwd: string
  dirs?: readonly string[]
  env: Record<string, string>
  files: [path: string, bytes: Uint8Array][]
  links?: readonly [path: string, target: string][]
  memory: number
  modes?: Record<string, number>
  stdin: Uint8Array
  stepsPerMs?: number | undefined
  timeMs: number
}

export type SciResult = {
  kind: string
  status: number
  stdout: string
  stderr: string
  // The files the run created or changed, and the paths it deleted, which python3 applies to the workspace.
  dirs?: string[]
  files: [path: string, bytes: Uint8Array][]
  links?: [path: string, target: string][]
  modes?: Record<string, number>
  deleted?: string[]
  truncated?: boolean
}

// A command a remote python3 run starts with subprocess or os.system, sent back to the shell that
// started the run: the files the script changed since the run began or since its last command, which
// that shell writes to its workspace first, and the command line, which it runs there. The result
// carries the files the command changed, which the run applies to its own copy.
export type SpawnRequest = {
  cwd: string
  deleted?: string[]
  dirs?: string[]
  env: Record<string, string>
  files: [path: string, bytes: Uint8Array][]
  links?: [path: string, target: string][]
  modes?: Record<string, number>
  script: string
  stdin: Uint8Array
}

export type SpawnResult = {
  deleted?: string[]
  dirs?: string[]
  files: [path: string, bytes: Uint8Array][]
  links?: [path: string, target: string][]
  modes?: Record<string, number>
  status: number
  stderr: Uint8Array
  stdout: Uint8Array
}

export type Spawn = (request: SpawnRequest) => Promise<SpawnResult>
