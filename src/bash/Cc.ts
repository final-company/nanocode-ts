export type CompileRequest = {
  args: readonly string[]
  files: [path: string, bytes: Uint8Array][]
  stdin?: Uint8Array
  tool: string
}

export type CompileResult = {
  exitCode: number
  files: [path: string, bytes: Uint8Array][]
  stderr: string
  stdout: string
}

export type Runner = (request: CompileRequest, signal: AbortSignal) => Promise<CompileResult>

export type Options = {
  run?: Runner
  unavailable?: string
}

type Fetcher = { fetch(input: string, init?: RequestInit): Promise<Response> }

type YowaspTree = { [name: string]: YowaspTree | Uint8Array | string }

type YowaspModule = {
  commands: Record<
    string,
    (
      args?: string[] | null,
      files?: YowaspTree,
      options?: {
        fetchProgress?: () => void
        stderr?: ((bytes: Uint8Array | null) => void) | null
        stdin?: ((byteLength: number) => Uint8Array | null) | null
        stdout?: ((bytes: Uint8Array | null) => void) | null
      },
    ) => Promise<YowaspTree> | YowaspTree
  >
  runLLVM?: (
    args?: string[] | null,
    files?: YowaspTree,
    options?: { fetchProgress?: () => void },
  ) => Promise<YowaspTree | undefined>
}

let loadedYowasp: Promise<YowaspModule> | undefined

async function loadYowasp(): Promise<YowaspModule> {
  loadedYowasp ??= (async () => {
    const specifier = '@yowasp/clang'
    const mod = (await import(specifier)) as unknown as YowaspModule
    if (typeof mod.runLLVM === 'function') await mod.runLLVM(null, {}, { fetchProgress: () => {} })
    return mod
  })().catch((error: unknown) => {
    loadedYowasp = undefined
    throw error
  })
  return loadedYowasp
}

function insertTree(root: YowaspTree, path: string, data: Uint8Array): void {
  const parts = path.split('/').filter(Boolean)
  if (!parts.length) return
  let node = root
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!
    const next = node[part]
    if (!next || typeof next === 'string' || next instanceof Uint8Array) {
      const dir: YowaspTree = {}
      node[part] = dir
      node = dir
    } else node = next
  }
  node[parts[parts.length - 1]!] = data
}

function collectTree(node: YowaspTree, prefix: string, out: [string, Uint8Array][]): void {
  const encoder = new TextEncoder()
  for (const [name, value] of Object.entries(node)) {
    const path = prefix ? prefix + '/' + name : name
    if (value instanceof Uint8Array) out.push([path, value])
    else if (typeof value === 'string') out.push([path, encoder.encode(value)])
    else if (value && typeof value === 'object') collectTree(value, path, out)
  }
}

export async function runLocal(request: CompileRequest): Promise<CompileResult> {
  const yowasp = await loadYowasp()
  const cmd = yowasp.commands[request.tool]
  if (!cmd)
    return {
      exitCode: 127,
      files: [],
      stderr: request.tool + ': tool not found\n',
      stdout: '',
    }
  const tree: YowaspTree = {}
  for (const [path, bytes] of request.files) insertTree(tree, path, bytes)
  const decoder = new TextDecoder()
  let stdout = ''
  let stderr = ''
  let stdinPos = 0
  const stdinBytes = request.stdin
  const stdinFn =
    stdinBytes === undefined
      ? null
      : (length: number): Uint8Array | null => {
          if (stdinPos >= stdinBytes.length) return null
          const slice = stdinBytes.subarray(
            stdinPos,
            Math.min(stdinBytes.length, stdinPos + length),
          )
          stdinPos += slice.length
          return slice
        }
  try {
    const resultTree = await cmd([...request.args], tree, {
      fetchProgress: () => {},
      stderr: (chunk) => {
        if (chunk) stderr += decoder.decode(chunk, { stream: true })
      },
      stdin: stdinFn,
      stdout: (chunk) => {
        if (chunk) stdout += decoder.decode(chunk, { stream: true })
      },
    })
    stdout += decoder.decode()
    stderr += decoder.decode()
    const outFiles: [string, Uint8Array][] = []
    if (resultTree) collectTree(resultTree, '', outFiles)
    return { exitCode: 0, files: outFiles, stderr, stdout }
  } catch (error) {
    stdout += decoder.decode()
    stderr += decoder.decode()
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number') {
      const outFiles: [string, Uint8Array][] = []
      if ('files' in error && error.files && typeof error.files === 'object')
        collectTree(error.files as YowaspTree, '', outFiles)
      return { exitCode: error.code, files: outFiles, stderr, stdout }
    }
    throw error
  }
}

function pack(header: object, files: readonly (readonly [string, Uint8Array])[]): Uint8Array {
  const json = new TextEncoder().encode(
    JSON.stringify({ ...header, files: files.map(([path, bytes]) => [path, bytes.length]) }),
  )
  const out = new Uint8Array(
    4 + json.length + files.reduce((sum, [, bytes]) => sum + bytes.length, 0),
  )
  new DataView(out.buffer).setUint32(0, json.length, true)
  out.set(json, 4)
  let at = 4 + json.length
  for (const [, bytes] of files) {
    out.set(bytes, at)
    at += bytes.length
  }
  return out
}

function unpack<Header>(raw: Uint8Array): {
  files: [string, Uint8Array][]
  header: Header
} {
  if (raw.length < 4) throw new Error('cc: the response body is too short')
  const length = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true)
  const header = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + length))) as Header & {
    files: [string, number][]
  }
  const files: [string, Uint8Array][] = []
  let at = 4 + length
  for (const [path, size] of header.files) {
    files.push([path, raw.subarray(at, at + size)])
    at += size
  }
  return { files, header }
}

function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}

function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
}

export function remote(target: Fetcher, options: { url?: string } = {}): Options {
  return {
    async run(request, signal) {
      const response = await target.fetch(options.url ?? 'https://cc/run', {
        body: pack(
          {
            args: request.args,
            stdin: request.stdin ? toBase64(request.stdin) : undefined,
            tool: request.tool,
          },
          request.files,
        ) as BodyInit,
        headers: { 'content-type': 'application/octet-stream' },
        method: 'POST',
        signal,
      })
      if (!response.ok)
        throw new Error(
          'cc answered ' + response.status + ': ' + (await response.text()).slice(0, 200),
        )
      const { files, header } = unpack<Omit<CompileResult, 'files'>>(
        new Uint8Array(await response.arrayBuffer()),
      )
      return { ...header, files }
    },
  }
}

export async function serve(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response('POST a cc request', { status: 405 })
  const { files, header } = unpack<{ args: string[]; stdin?: string; tool: string }>(
    new Uint8Array(await request.arrayBuffer()),
  )
  const ran = await runLocal({
    args: header.args,
    files,
    ...(header.stdin !== undefined ? { stdin: fromBase64(header.stdin) } : {}),
    tool: header.tool,
  })
  return new Response(
    pack({ exitCode: ran.exitCode, stderr: ran.stderr, stdout: ran.stdout }, ran.files) as BodyInit,
    { headers: { 'content-type': 'application/octet-stream' } },
  )
}
