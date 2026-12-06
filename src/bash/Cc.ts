export type CompileRequest = {
  args: readonly string[]
  cwd?: string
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

export type CacheOptions = {
  maxBytes?: number
}

export type CacheStats = {
  bytes: number
  entries: number
  hits: number
  maxBytes: number
  misses: number
}

export type Options = {
  cache?: boolean | CacheOptions
  run?: Runner
  unavailable?: string
}

export type RunOptions = {
  cache?: boolean | CacheOptions
}

export type Service = {
  run(request: CompileRequest): Promise<CompileResult>
}

export const DEFAULT_CACHE_MAX_BYTES = 16 * 1024 * 1024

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

type CacheEntry = {
  bytes: number
  result: CompileResult
}

const textEncoder = new TextEncoder()
const cacheVersionBytes = textEncoder.encode('cc-cache-v1\0')

function cloneResult(result: CompileResult): CompileResult {
  return {
    exitCode: result.exitCode,
    files: result.files.map(([path, bytes]) => [path, new Uint8Array(bytes)]),
    stderr: result.stderr,
    stdout: result.stdout,
  }
}

function resultByteSize(result: CompileResult): number {
  let bytes =
    textEncoder.encode(result.stdout).byteLength + textEncoder.encode(result.stderr).byteLength
  for (const [, data] of result.files) bytes += data.byteLength
  return bytes
}

class LruCompileCache {
  private readonly entries = new Map<string, CacheEntry>()
  private totalBytes = 0
  private maxBytes: number
  private hits = 0
  private misses = 0

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, maxBytes)
  }

  get(key: string): CompileResult | undefined {
    const entry = this.entries.get(key)
    if (!entry) {
      this.misses++
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.hits++
    return cloneResult(entry.result)
  }

  set(key: string, result: CompileResult): void {
    const existing = this.entries.get(key)
    if (existing) {
      this.entries.delete(key)
      this.totalBytes -= existing.bytes
    }
    const bytes = resultByteSize(result)
    if (this.maxBytes <= 0 || bytes > this.maxBytes) return
    while (this.totalBytes + bytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest) this.totalBytes -= oldest.bytes
    }
    this.entries.set(key, { bytes, result: cloneResult(result) })
    this.totalBytes += bytes
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
    this.hits = 0
    this.misses = 0
  }

  setMaxBytes(maxBytes: number): void {
    this.maxBytes = Math.max(0, maxBytes)
    while (this.totalBytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest) this.totalBytes -= oldest.bytes
    }
  }

  stats(): CacheStats {
    return {
      bytes: this.totalBytes,
      entries: this.entries.size,
      hits: this.hits,
      maxBytes: this.maxBytes,
      misses: this.misses,
    }
  }
}

const defaultCache = new LruCompileCache(DEFAULT_CACHE_MAX_BYTES)

export function clearCache(): void {
  defaultCache.clear()
}

export function cacheStats(): CacheStats {
  return defaultCache.stats()
}

export function setCacheMaxBytes(maxBytes: number): void {
  defaultCache.setMaxBytes(maxBytes)
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0')
  return out
}

export async function cacheKey(request: CompileRequest): Promise<string> {
  const toolBytes = textEncoder.encode(request.tool)
  const cwdBytes = textEncoder.encode(request.cwd ?? '')
  const argBytes = request.args.map((arg) => textEncoder.encode(arg))
  const sortedFiles = [...request.files].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const filePathBytes = sortedFiles.map(([path]) => textEncoder.encode(path))

  let total =
    cacheVersionBytes.byteLength +
    4 +
    toolBytes.byteLength +
    4 +
    cwdBytes.byteLength +
    4 +
    1 +
    (request.stdin ? 4 + request.stdin.byteLength : 0) +
    4
  for (const arg of argBytes) total += 4 + arg.byteLength
  for (let i = 0; i < sortedFiles.length; i++)
    total += 4 + filePathBytes[i]!.byteLength + 4 + sortedFiles[i]![1].byteLength

  const buffer = new ArrayBuffer(total)
  const payload = new Uint8Array(buffer)
  const view = new DataView(buffer)
  let at = 0

  const writeBytes = (bytes: Uint8Array) => {
    view.setUint32(at, bytes.byteLength, true)
    at += 4
    payload.set(bytes, at)
    at += bytes.byteLength
  }

  payload.set(cacheVersionBytes, at)
  at += cacheVersionBytes.byteLength
  writeBytes(toolBytes)
  writeBytes(cwdBytes)
  view.setUint32(at, argBytes.length, true)
  at += 4
  for (const arg of argBytes) writeBytes(arg)

  if (request.stdin !== undefined) {
    payload[at++] = 1
    writeBytes(request.stdin)
  } else {
    payload[at++] = 0
  }

  view.setUint32(at, sortedFiles.length, true)
  at += 4
  for (let i = 0; i < sortedFiles.length; i++) {
    writeBytes(filePathBytes[i]!)
    writeBytes(sortedFiles[i]![1])
  }

  const digest = await crypto.subtle.digest('SHA-256', payload)
  return toHex(new Uint8Array(digest))
}

function resolveCache(cache?: boolean | CacheOptions): LruCompileCache | undefined {
  if (cache === false) return undefined
  if (typeof cache === 'object' && cache !== null && cache.maxBytes !== undefined)
    return new LruCompileCache(cache.maxBytes)
  return defaultCache
}

export function withCache(runner: Runner, cache?: boolean | CacheOptions): Runner {
  const store = resolveCache(cache)
  if (!store) return runner
  return async (request, signal) => {
    const key = await cacheKey(request)
    const cached = store.get(key)
    if (cached) return cached
    const result = await runner(request, signal)
    if (!signal.aborted) store.set(key, result)
    return result
  }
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

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function collectChangedTree(
  node: YowaspTree,
  prefix: string,
  inputs: ReadonlyMap<string, Uint8Array>,
  out: [string, Uint8Array][],
): void {
  for (const [name, value] of Object.entries(node)) {
    const path = prefix ? prefix + '/' + name : name
    if (value instanceof Uint8Array) {
      const before = inputs.get(path)
      if (!before || !sameBytes(before, value)) out.push([path, value])
    } else if (typeof value === 'string') {
      const encoded = textEncoder.encode(value)
      const before = inputs.get(path)
      if (!before || !sameBytes(before, encoded)) out.push([path, encoded])
    } else if (value && typeof value === 'object') {
      collectChangedTree(value, path, inputs, out)
    }
  }
}

async function executeYowasp(request: CompileRequest): Promise<CompileResult> {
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
  const inputs = new Map<string, Uint8Array>()
  for (const [path, bytes] of request.files) {
    const normalized = path.split('/').filter(Boolean).join('/')
    if (normalized) inputs.set(normalized, bytes)
    insertTree(tree, path, bytes)
  }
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
    if (resultTree) collectChangedTree(resultTree, '', inputs, outFiles)
    return { exitCode: 0, files: outFiles, stderr, stdout }
  } catch (error) {
    stdout += decoder.decode()
    stderr += decoder.decode()
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number') {
      const outFiles: [string, Uint8Array][] = []
      if ('files' in error && error.files && typeof error.files === 'object')
        collectChangedTree(error.files as YowaspTree, '', inputs, outFiles)
      return { exitCode: error.code, files: outFiles, stderr, stdout }
    }
    throw error
  }
}

export async function runLocal(
  request: CompileRequest,
  options?: RunOptions,
): Promise<CompileResult> {
  const store = resolveCache(options?.cache)
  if (!store) return executeYowasp(request)
  const key = await cacheKey(request)
  const cached = store.get(key)
  if (cached) return cached
  const result = await executeYowasp(request)
  store.set(key, result)
  return result
}

export function run(request: CompileRequest, options?: RunOptions): Promise<CompileResult> {
  return runLocal(request, options)
}

function pack(header: object, files: readonly (readonly [string, Uint8Array])[]): Uint8Array {
  const json = textEncoder.encode(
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

export function remote(
  target: Fetcher,
  options: { cache?: boolean | CacheOptions; url?: string } = {},
): Options {
  return {
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    async run(request, signal) {
      const response = await target.fetch(options.url ?? 'https://cc/run', {
        body: pack(
          {
            args: request.args,
            ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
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

export function rpc(target: Service, options: { cache?: boolean | CacheOptions } = {}): Options {
  return {
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    run(request, signal) {
      const ran = target.run(request)
      if (!signal) return ran
      return new Promise<CompileResult>((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new Error('cc: cancelled'))
        if (signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })
        ran.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      })
    },
  }
}

export async function serve(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response('POST a cc request', { status: 405 })
  const { files, header } = unpack<{
    args: string[]
    cwd?: string
    stdin?: string
    tool: string
  }>(new Uint8Array(await request.arrayBuffer()))
  const ran = await runLocal({
    args: header.args,
    ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
    files,
    ...(header.stdin !== undefined ? { stdin: fromBase64(header.stdin) } : {}),
    tool: header.tool,
  })
  return new Response(
    pack({ exitCode: ran.exitCode, stderr: ran.stderr, stdout: ran.stdout }, ran.files) as BodyInit,
    { headers: { 'content-type': 'application/octet-stream' } },
  )
}
