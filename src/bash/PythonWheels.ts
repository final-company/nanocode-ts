import { decode, encode } from './internal/Fs.ts'
import { embeddedDistList, sitePackages } from './internal/python/index.ts'
import { contents, readEntries, unsafe } from './internal/commands/zip.ts'

export class FetchError extends Error {
  override readonly name = 'PythonWheels.FetchError'
}

export type FileEntry = {
  data: Uint8Array
  executable: boolean
  path: string
}

export type Requirement = {
  name: string
  version?: string
}

export type Materialized = {
  files: FileEntry[]
  native: string[]
  packages: string[]
}

export const defaultProvidedPackages: ReadonlySet<string> = new Set([
  'contourpy',
  'cycler',
  'fonttools',
  'kiwisolver',
  'markupsafe',
  'matplotlib',
  'msgpack',
  'numpy',
  'packaging',
  'pandas',
  'pillow',
  'pip',
  'pydantic',
  'pydantic-core',
  'pyparsing',
  'pysha3',
  'python-dateutil',
  'pyyaml',
  'regex',
  'setuptools',
  'six',
  'ujson',
  'uv',
  'wheel',
  ...embeddedDistList().map((entry) => entry.key),
])

export function normalizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-')
}

function markerMatches(marker: string): boolean {
  const m = marker.trim()
  if (!m) return true
  if (/\bextra\s*(?:==|in\b)/i.test(m)) return false
  if (/sys_platform\s*==\s*['"](win32|darwin|cygwin|freebsd)['"]/i.test(m)) return false
  if (/os_name\s*==\s*['"]nt['"]/i.test(m)) return false
  if (/platform_system\s*==\s*['"](Windows|Darwin)['"]/i.test(m)) return false
  if (/implementation_name\s*==\s*['"]pypy['"]/i.test(m)) return false
  const pyLt = /python_version\s*<\s*['"]3\.(\d+)['"]/.exec(m)
  if (pyLt && Number(pyLt[1]) <= 14) return false
  const pyLe = /python_version\s*<=\s*['"]3\.(\d+)['"]/.exec(m)
  if (pyLe && Number(pyLe[1]) < 14) return false
  const pyEq = /python_version\s*==\s*['"]3\.(\d+)['"]/.exec(m)
  if (pyEq && Number(pyEq[1]) !== 14) return false
  return true
}

export function parseRequirement(raw: string): Requirement | undefined {
  const clean = raw.replace(/#.*$/, '').trim()
  if (!clean || clean.startsWith('-')) return undefined
  const [specPart, markerPart] = clean.split(';', 2)
  if (markerPart !== undefined && !markerMatches(markerPart)) return undefined
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$/.exec(specPart!.trim())
  if (!match) return undefined
  const name = normalizeName(match[1]!)
  const rest = match[2]!.trim()
  const pinned = /^==\s*([A-Za-z0-9._+-]+)/.exec(rest)
  return pinned ? { name, version: pinned[1]! } : { name }
}

export function parseRequirements(text: string): Requirement[] {
  const out: Requirement[] = []
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    const parsed = parseRequirement(line)
    if (parsed) out.push(parsed)
  }
  return out
}

export function parsePyproject(text: string): Requirement[] {
  const out: Requirement[] = []
  const lines = text.replaceAll('\r\n', '\n').split('\n')
  let inDeps = false
  let section = ''
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const sec = /^\[(.+)\]$/.exec(line)
    if (sec) {
      section = sec[1]!.trim()
      inDeps = false
      continue
    }
    if (
      (section === 'project' && /^dependencies\s*=\s*\[/.test(line)) ||
      (section === 'dependency-groups' && /=\s*\[/.test(line))
    ) {
      inDeps = true
    }
    if (inDeps) {
      for (const m of line.matchAll(/["']([^"']+)["']/g)) {
        const parsed = parseRequirement(m[1]!)
        if (parsed) out.push(parsed)
      }
      if (line.includes(']')) inDeps = false
    }
  }
  return out
}

export function isPureWheelFilename(filenameOrUrl: string): boolean {
  const name = filenameOrUrl.split('/').pop() ?? filenameOrUrl
  if (!name.endsWith('.whl')) return false
  const stem = name.slice(0, -4)
  const parts = stem.split('-')
  if (parts.length < 5) return false
  const abi = parts[parts.length - 2]!
  const plat = parts[parts.length - 1]!
  return abi === 'none' && plat === 'any'
}

function metadataRequires(bytes: Uint8Array): Requirement[] {
  const out: Requirement[] = []
  for (const line of decode(bytes).replaceAll('\r\n', '\n').split('\n')) {
    if (!line.startsWith('Requires-Dist:')) continue
    const parsed = parseRequirement(line.slice('Requires-Dist:'.length))
    if (parsed) out.push(parsed)
  }
  return out
}

export async function unpackWheel(
  wheelBytes: Uint8Array,
  targetSitePackages = sitePackages,
): Promise<{ deps: Requirement[]; files: FileEntry[] }> {
  const { entries } = readEntries(wheelBytes)
  const files: FileEntry[] = []
  let deps: Requirement[] = []
  const base = targetSitePackages.replace(/^\/+|\/+$/g, '')
  for (const entry of entries) {
    if (entry.directory || unsafe(entry.name)) continue
    const rel = entry.name.replace(/^\/+/, '')
    if (!rel) continue
    const data = await contents(wheelBytes, entry)
    if (/^[^/]+\.dist-info\/METADATA$/.test(rel)) deps = metadataRequires(data)
    const dataMatch = /^[^/]+\.data\/(purelib|platlib)\/(.+)$/.exec(rel)
    if (dataMatch) {
      files.push({ data, executable: false, path: base + '/' + dataMatch[2]! })
      continue
    }
    const scriptMatch = /^[^/]+\.data\/scripts\/(.+)$/.exec(rel)
    if (scriptMatch) {
      files.push({ data, executable: true, path: 'usr/local/bin/' + scriptMatch[1]! })
      continue
    }
    files.push({ data, executable: false, path: base + '/' + rel })
  }
  return { deps, files }
}

export function venvWrappers(venvPath: string): FileEntry[] {
  const clean = venvPath.replace(/^\/+|\/+$/g, '')
  if (!clean) return []
  const py = encode('#!/bin/sh\nexec python3 "$@"\n')
  const pip = encode('#!/bin/sh\nexec pip "$@"\n')
  const pytest = encode('#!/bin/sh\nexec python3 -m pytest "$@"\n')
  return [
    { data: py, executable: true, path: clean + '/bin/python' },
    { data: py, executable: true, path: clean + '/bin/python3' },
    { data: pip, executable: true, path: clean + '/bin/pip' },
    { data: pip, executable: true, path: clean + '/bin/pip3' },
    { data: pytest, executable: true, path: clean + '/bin/pytest' },
  ]
}

export async function materialize(options: materialize.Options): Promise<Materialized> {
  const fetcher = options.fetch ?? fetch
  const provided = new Set<string>([
    ...defaultProvidedPackages,
    ...(options.provided ?? []).map(normalizeName),
  ])
  const target = options.sitePackages ?? sitePackages
  const files: FileEntry[] = []
  const seenFiles = new Set<string>()
  const visited = new Set<string>()
  const packages: string[] = []
  const native: string[] = []
  const queue: Requirement[] = [...options.requirements]

  while (queue.length) {
    const req = queue.shift()!
    const key = normalizeName(req.name)
    if (!key || visited.has(key) || provided.has(key)) continue
    visited.add(key)

    const url = req.version
      ? 'https://pypi.org/pypi/' +
        encodeURIComponent(key) +
        '/' +
        encodeURIComponent(req.version) +
        '/json'
      : 'https://pypi.org/pypi/' + encodeURIComponent(key) + '/json'
    const resp = await fetcher(url)
    if (!resp.ok) {
      if (req.version) {
        const fallback = await fetcher('https://pypi.org/pypi/' + encodeURIComponent(key) + '/json')
        if (!fallback.ok) {
          native.push(key)
          continue
        }
        const meta = (await fallback.json()) as {
          urls?: { filename?: string; packagetype?: string; url?: string }[]
        }
        const wheel = (meta.urls ?? []).find(
          (item) =>
            item.packagetype === 'bdist_wheel' &&
            item.filename &&
            isPureWheelFilename(item.filename),
        )
        if (!wheel?.url) {
          native.push(key)
          continue
        }
        const dl = await fetcher(wheel.url)
        if (!dl.ok) throw new FetchError(wheel.url + ' answered ' + dl.status)
        const unpacked = await unpackWheel(new Uint8Array(await dl.arrayBuffer()), target)
        packages.push(key)
        for (const f of unpacked.files) {
          if (seenFiles.has(f.path)) continue
          seenFiles.add(f.path)
          files.push(f)
        }
        for (const dep of unpacked.deps) if (!visited.has(dep.name)) queue.push(dep)
        continue
      }
      native.push(key)
      continue
    }
    const meta = (await resp.json()) as {
      urls?: { filename?: string; packagetype?: string; url?: string }[]
    }
    const wheel = (meta.urls ?? []).find(
      (item) =>
        item.packagetype === 'bdist_wheel' && item.filename && isPureWheelFilename(item.filename),
    )
    if (!wheel?.url) {
      native.push(key)
      continue
    }
    const dl = await fetcher(wheel.url)
    if (!dl.ok) throw new FetchError(wheel.url + ' answered ' + dl.status)
    const unpacked = await unpackWheel(new Uint8Array(await dl.arrayBuffer()), target)
    packages.push(key)
    for (const f of unpacked.files) {
      if (seenFiles.has(f.path)) continue
      seenFiles.add(f.path)
      files.push(f)
    }
    for (const dep of unpacked.deps) if (!visited.has(dep.name)) queue.push(dep)
  }

  return { files, native, packages }
}

export declare namespace materialize {
  type Options = {
    fetch?: typeof fetch
    provided?: readonly string[]
    requirements: readonly Requirement[]
    sitePackages?: string
  }
}
