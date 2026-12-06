import type * as Command from '../Command.ts'
import { normalize, resolvePath, type FileSystem } from '../FileSystem.ts'
import { checkSyntax } from '../Js.ts'
import { stripTypeScript } from './Bun.ts'
import { baseOf, decode, encode, parentOf } from './Fs.ts'

export type ToolchainDeps = {
  runNode: (
    ctx: Command.Context,
    args: string[],
    extraGlobals?: Record<string, unknown>,
  ) => Promise<number>
}

function shellQuote(arg: string): string {
  return "'" + arg.replaceAll("'", "'\\''") + "'"
}

async function mkdirp(fs: FileSystem, dir: string): Promise<void> {
  const target = normalize(dir)
  if (target === '/') return
  const existing = await fs.stat(target).catch(() => null)
  if (existing?.kind === 'directory') return
  await mkdirp(fs, parentOf(target))
  try {
    await fs.mkdir(target)
  } catch {
    const again = await fs.stat(target).catch(() => null)
    if (again?.kind !== 'directory') throw new Error(`Failed to create directory: ${target}`)
  }
}

async function readText(fs: FileSystem, path: string): Promise<string | null> {
  try {
    return decode(await fs.read(path))
  } catch {
    return null
  }
}

async function isFile(fs: FileSystem, path: string): Promise<boolean> {
  const st = await fs.stat(path).catch(() => null)
  return st?.kind === 'file'
}

async function isDir(fs: FileSystem, path: string): Promise<boolean> {
  const st = await fs.stat(path).catch(() => null)
  return st?.kind === 'directory'
}

function isShellScript(content: string): boolean {
  const firstLine = content.split('\n', 1)[0] ?? ''
  if (!firstLine.startsWith('#!')) return false
  return /\b(?:sh|bash|dash|zsh)\b/.test(firstLine)
}

async function findBinUpwards(
  fs: FileSystem,
  startDir: string,
  relPath: string,
): Promise<string | null> {
  let dir = normalize(startDir)
  while (true) {
    const candidate = resolvePath(dir, relPath)
    if (await isFile(fs, candidate)) return candidate
    const parent = parentOf(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// ---------------------------------------------------------------------------
// Workspace & Package Manager Helpers (npm / pnpm / yarn / corepack)
// ---------------------------------------------------------------------------

type PackageJson = {
  name?: string
  scripts?: Record<string, string>
  workspaces?: string[] | { packages?: string[] }
}

async function readPackageJson(fs: FileSystem, dir: string): Promise<PackageJson | null> {
  const text = await readText(fs, resolvePath(dir, 'package.json'))
  if (text === null) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? (parsed as PackageJson) : null
  } catch {
    return null
  }
}

function parsePnpmWorkspaceYaml(yaml: string): string[] {
  const patterns: string[] = []
  const lines = yaml.split(/\r?\n/)
  let inPackages = false
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '')
    if (!line.trim()) continue
    if (!inPackages) {
      if (/^\s*packages\s*:\s*$/.test(line)) {
        inPackages = true
      }
      continue
    }
    const itemMatch = line.match(/^\s+-\s+(.+?)\s*$/)
    if (itemMatch) {
      let val = itemMatch[1]!.trim()
      if (
        (val.startsWith("'") && val.endsWith("'")) ||
        (val.startsWith('"') && val.endsWith('"'))
      ) {
        val = val.slice(1, -1)
      }
      if (val) patterns.push(val)
    } else if (/^\S/.test(line)) {
      break
    }
  }
  return patterns
}

function globToRegExp(pattern: string): RegExp {
  let out = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
        } else {
          out += '.*'
          i += 2
        }
      } else {
        out += '[^/]*'
        i += 1
      }
    } else if (ch === '?') {
      out += '[^/]'
      i += 1
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += '\\' + ch
      i += 1
    } else {
      out += ch
      i += 1
    }
  }
  out += '$'
  return new RegExp(out)
}

async function listSubdirsRecursive(
  fs: FileSystem,
  rootDir: string,
  relBase: string,
  maxDepth: number,
  out: string[],
): Promise<void> {
  if (maxDepth < 0) return
  const absDir = relBase ? resolvePath(rootDir, relBase) : rootDir
  const entries = await fs.list(absDir).catch(() => [] as string[])
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'dist') continue
    const rel = relBase ? relBase + '/' + entry : entry
    const full = resolvePath(rootDir, rel)
    if (await isDir(fs, full)) {
      out.push(rel)
      await listSubdirsRecursive(fs, rootDir, rel, maxDepth - 1, out)
    }
  }
}

async function expandWorkspacePatterns(
  fs: FileSystem,
  rootDir: string,
  patterns: string[],
): Promise<string[]> {
  const positives: string[] = []
  const negatives: RegExp[] = []
  for (const raw of patterns) {
    const cleaned = raw.trim().replace(/^\.\//, '').replace(/\/+$/, '')
    if (!cleaned) continue
    if (cleaned.startsWith('!')) {
      negatives.push(globToRegExp(cleaned.slice(1).replace(/^\.\//, '')))
    } else {
      positives.push(cleaned)
    }
  }
  if (!positives.length) return []

  const allDirs: string[] = []
  const needsDeep = positives.some((p) => p.includes('**'))
  if (needsDeep) {
    await listSubdirsRecursive(fs, rootDir, '', 6, allDirs)
  } else {
    let maxSegs = 1
    for (const p of positives) {
      const segs = p.split('/').length
      if (segs > maxSegs) maxSegs = segs
    }
    await listSubdirsRecursive(fs, rootDir, '', maxSegs, allDirs)
  }

  const matched = new Set<string>()
  for (const pattern of positives) {
    if (!pattern.includes('*') && !pattern.includes('?')) {
      const full = resolvePath(rootDir, pattern)
      if (await isDir(fs, full)) {
        if (!negatives.some((neg) => neg.test(pattern))) matched.add(full)
      }
      continue
    }
    const re = globToRegExp(pattern)
    for (const rel of allDirs) {
      if (re.test(rel) && !negatives.some((neg) => neg.test(rel))) {
        matched.add(resolvePath(rootDir, rel))
      }
    }
  }

  const results: string[] = []
  for (const dir of [...matched].sort()) {
    if (await isFile(fs, resolvePath(dir, 'package.json'))) {
      results.push(dir)
    }
  }
  return results
}

async function findWorkspaceRootAndPatterns(
  fs: FileSystem,
  startDir: string,
): Promise<{ rootDir: string; patterns: string[] }> {
  let dir = normalize(startDir)
  while (true) {
    const pnpmYaml = await readText(fs, resolvePath(dir, 'pnpm-workspace.yaml'))
    if (pnpmYaml !== null) {
      const patterns = parsePnpmWorkspaceYaml(pnpmYaml)
      if (patterns.length > 0) return { rootDir: dir, patterns }
    }
    const pkg = await readPackageJson(fs, dir)
    if (pkg?.workspaces) {
      const patterns = Array.isArray(pkg.workspaces)
        ? pkg.workspaces
        : Array.isArray(pkg.workspaces.packages)
          ? pkg.workspaces.packages
          : []
      if (patterns.length > 0) return { rootDir: dir, patterns }
    }
    const parent = parentOf(dir)
    if (parent === dir) return { rootDir: normalize(startDir), patterns: [] }
    dir = parent
  }
}

async function resolveWorkspacePackage(
  fs: FileSystem,
  startDir: string,
  rawFilter: string,
): Promise<{ rootDir: string; targetDir: string } | null> {
  const { rootDir, patterns } = await findWorkspaceRootAndPatterns(fs, startDir)
  // Strip pnpm graph selectors like ...foo or foo... or ^foo
  const filter = rawFilter
    .replace(/^\.{3}|(?:\.{3})$/g, '')
    .replace(/^\^/, '')
    .trim()

  // Direct path match (e.g. ./packages/web or packages/web)
  if (filter.startsWith('./') || filter.startsWith('../') || filter.startsWith('/')) {
    const direct = resolvePath(startDir, filter)
    if (await isFile(fs, resolvePath(direct, 'package.json'))) {
      return { rootDir, targetDir: direct }
    }
    const fromRoot = resolvePath(rootDir, filter)
    if (await isFile(fs, resolvePath(fromRoot, 'package.json'))) {
      return { rootDir, targetDir: fromRoot }
    }
  }

  const dirs = await expandWorkspacePatterns(fs, rootDir, patterns)
  type Candidate = { dir: string; rel: string; name: string | undefined }
  const candidates: Candidate[] = []
  for (const dir of dirs) {
    const pkg = await readPackageJson(fs, dir)
    const rel = dir.startsWith(rootDir + '/') ? dir.slice(rootDir.length + 1) : dir
    candidates.push({ dir, rel, name: pkg?.name })
  }

  // 1. Exact package name
  for (const c of candidates) {
    if (c.name === filter) return { rootDir, targetDir: c.dir }
  }
  // 2. Relative path match
  const cleanRel = filter.replace(/^\.\//, '').replace(/\/+$/, '')
  for (const c of candidates) {
    if (c.rel === cleanRel) return { rootDir, targetDir: c.dir }
  }
  // 3. Unscoped package name or directory basename
  for (const c of candidates) {
    if (c.name && c.name.includes('/') && c.name.split('/')[1] === filter) {
      return { rootDir, targetDir: c.dir }
    }
    if (baseOf(c.dir) === filter) return { rootDir, targetDir: c.dir }
  }
  // 4. Glob filter match
  if (filter.includes('*') || filter.includes('?')) {
    const re = globToRegExp(filter)
    for (const c of candidates) {
      if ((c.name && re.test(c.name)) || re.test(c.rel)) {
        return { rootDir, targetDir: c.dir }
      }
    }
  }

  // Fallback: direct relative directory under rootDir even without workspace config
  const fallbackDir = resolvePath(rootDir, cleanRel)
  if (await isFile(fs, resolvePath(fallbackDir, 'package.json'))) {
    return { rootDir, targetDir: fallbackDir }
  }

  return null
}

function buildBinPath(targetDir: string, rootDir: string): string {
  const targetBin = resolvePath(targetDir, 'node_modules/.bin')
  const rootBin = resolvePath(rootDir, 'node_modules/.bin')
  return targetBin === rootBin ? targetBin : targetBin + ':' + rootBin
}

async function execInDir(
  ctx: Command.Context,
  targetDir: string,
  rootDir: string,
  script: string,
): Promise<number> {
  const binPrefix = buildBinPath(targetDir, rootDir)
  const cmd = `export PATH=${shellQuote(binPrefix)}:"$PATH"; cd ${shellQuote(targetDir)} && ${script}`
  const ran = await ctx.exec(cmd)
  if (ran.stdout) ctx.stdout.write(ran.stdout)
  return ran.status
}

async function runBinOrExec(
  deps: ToolchainDeps,
  ctx: Command.Context,
  targetDir: string,
  rootDir: string,
  binName: string,
  binArgs: string[],
): Promise<number> {
  const candidates = [resolvePath(targetDir, 'node_modules/.bin/' + binName)]
  const rootCandidate = resolvePath(rootDir, 'node_modules/.bin/' + binName)
  if (rootCandidate !== candidates[0]) candidates.push(rootCandidate)

  for (const binPath of candidates) {
    if (await isFile(ctx.fs, binPath)) {
      const content = await readText(ctx.fs, binPath)
      if (content !== null && !isShellScript(content)) {
        const binPrefix = buildBinPath(targetDir, rootDir)
        const nextEnv = {
          ...ctx.env,
          PATH: ctx.env.PATH ? binPrefix + ':' + ctx.env.PATH : binPrefix,
        }
        return deps.runNode({ ...ctx, cwd: targetDir, env: nextEnv }, [binPath, ...binArgs])
      }
      const script = [shellQuote(binPath), ...binArgs.map(shellQuote)].join(' ')
      return execInDir(ctx, targetDir, rootDir, script)
    }
  }

  const script = [shellQuote(binName), ...binArgs.map(shellQuote)].join(' ')
  return execInDir(ctx, targetDir, rootDir, script)
}

type PmName = 'npm' | 'pnpm' | 'yarn'

const PM_VERSIONS: Record<PmName, string> = {
  npm: '10.9.2',
  pnpm: '9.15.4',
  yarn: '1.22.22',
}

function createPmHandler(pm: PmName, deps: ToolchainDeps): Command.Handler {
  return async (ctx) => {
    const rawArgs = ctx.args.slice()
    if (rawArgs[0] === '--version' || rawArgs[0] === '-v') {
      ctx.stdout.write(PM_VERSIONS[pm] + '\n')
      return 0
    }

    let workspaceFilter: string | undefined
    let explicitDir: string | undefined
    const rest: string[] = []

    let i = 0
    if (pm === 'yarn' && rawArgs[0] === 'workspace' && rawArgs.length >= 2) {
      workspaceFilter = rawArgs[1]
      i = 2
    }

    for (; i < rawArgs.length; i++) {
      const arg = rawArgs[i]!
      if (arg === '--') {
        rest.push(...rawArgs.slice(i))
        break
      }
      if (pm === 'pnpm') {
        if (arg === '--filter' || arg === '-F') {
          workspaceFilter = rawArgs[++i]
          continue
        }
        if (arg.startsWith('--filter=')) {
          workspaceFilter = arg.slice('--filter='.length)
          continue
        }
        if (arg.startsWith('-F=')) {
          workspaceFilter = arg.slice('-F='.length)
          continue
        }
        if (arg === '-C' || arg === '--dir') {
          explicitDir = rawArgs[++i]
          continue
        }
        if (arg.startsWith('--dir=')) {
          explicitDir = arg.slice('--dir='.length)
          continue
        }
      } else if (pm === 'npm') {
        if (arg === '-w' || arg === '--workspace') {
          workspaceFilter = rawArgs[++i]
          continue
        }
        if (arg.startsWith('--workspace=')) {
          workspaceFilter = arg.slice('--workspace='.length)
          continue
        }
        if (arg === '--prefix') {
          explicitDir = rawArgs[++i]
          continue
        }
        if (arg.startsWith('--prefix=')) {
          explicitDir = arg.slice('--prefix='.length)
          continue
        }
      } else if (pm === 'yarn') {
        if (arg === '--cwd') {
          explicitDir = rawArgs[++i]
          continue
        }
        if (arg.startsWith('--cwd=')) {
          explicitDir = arg.slice('--cwd='.length)
          continue
        }
      }
      rest.push(arg)
    }

    const baseDir = explicitDir ? resolvePath(ctx.cwd, explicitDir) : ctx.cwd
    let rootDir = baseDir
    let targetDir = baseDir

    if (workspaceFilter !== undefined) {
      const resolved = await resolveWorkspacePackage(ctx.fs, baseDir, workspaceFilter)
      if (!resolved) {
        ctx.stderr.write(`${pm}: workspace package not found: ${workspaceFilter}\n`)
        return 1
      }
      rootDir = resolved.rootDir
      targetDir = resolved.targetDir
    } else {
      const ws = await findWorkspaceRootAndPatterns(ctx.fs, baseDir)
      rootDir = ws.rootDir
    }

    const sub = rest[0]
    if (!sub) {
      if (pm === 'yarn') {
        return handleInstall(ctx, pm, targetDir, rootDir, [])
      }
      ctx.stdout.write(`${pm} ${PM_VERSIONS[pm]}\n`)
      return 0
    }

    if (sub === '--version' || sub === '-v') {
      ctx.stdout.write(PM_VERSIONS[pm] + '\n')
      return 0
    }

    if (sub === 'install' || sub === 'ci' || sub === 'add' || sub === 'i') {
      return handleInstall(ctx, pm, targetDir, rootDir, rest.slice(1))
    }

    if (sub === 'exec') {
      const execArgs = rest.slice(1)
      if (execArgs[0] === '--') execArgs.shift()
      const binName = execArgs[0]
      if (!binName) {
        ctx.stderr.write(`${pm} exec: missing command\n`)
        return 1
      }
      return runBinOrExec(deps, ctx, targetDir, rootDir, binName, execArgs.slice(1))
    }

    if (sub === 'run' || sub === 'run-script') {
      const scriptName = rest[1]
      const pkg = await readPackageJson(ctx.fs, targetDir)
      if (!scriptName) {
        const names = Object.keys(pkg?.scripts ?? {})
        for (const n of names) ctx.stdout.write(`  ${n}\n`)
        return 0
      }
      const extraArgs = rest.slice(2)
      if (extraArgs[0] === '--') extraArgs.shift()
      return runPackageScript(ctx, pm, targetDir, rootDir, pkg, scriptName, extraArgs)
    }

    // Direct script invocation: test, build, start, or any script defined in package.json
    const pkg = await readPackageJson(ctx.fs, targetDir)
    const extraArgs = rest.slice(1)
    if (extraArgs[0] === '--') extraArgs.shift()

    if (pkg?.scripts && typeof pkg.scripts[sub] === 'string') {
      return runPackageScript(ctx, pm, targetDir, rootDir, pkg, sub, extraArgs)
    }

    if (sub === 'test' || sub === 'build' || sub === 'start') {
      ctx.stderr.write(`${pm}: missing script: ${sub}\n`)
      return 1
    }

    // pnpm/yarn also allow invoking binaries directly from node_modules/.bin
    if (pm === 'pnpm' || pm === 'yarn') {
      const localBin = resolvePath(targetDir, 'node_modules/.bin/' + sub)
      const rootBin = resolvePath(rootDir, 'node_modules/.bin/' + sub)
      if ((await isFile(ctx.fs, localBin)) || (await isFile(ctx.fs, rootBin))) {
        return runBinOrExec(deps, ctx, targetDir, rootDir, sub, extraArgs)
      }
    }

    ctx.stderr.write(`${pm}: unknown command or missing script: ${sub}\n`)
    return 1
  }
}

async function handleInstall(
  ctx: Command.Context,
  pm: PmName,
  targetDir: string,
  rootDir: string,
  args: string[],
): Promise<number> {
  const hasNodeModules =
    (await isDir(ctx.fs, resolvePath(targetDir, 'node_modules'))) ||
    (await isDir(ctx.fs, resolvePath(rootDir, 'node_modules')))
  const offlineOrFrozen = args.some(
    (a) => a === '--offline' || a === '--frozen-lockfile' || a === '--prefer-offline',
  )
  if (hasNodeModules || offlineOrFrozen) {
    return 0
  }
  ctx.stderr.write(
    `${pm} install: cannot install packages without network access (node_modules is not pre-materialized)\n`,
  )
  return 1
}

async function runPackageScript(
  ctx: Command.Context,
  pm: PmName,
  targetDir: string,
  rootDir: string,
  pkg: PackageJson | null,
  scriptName: string,
  extraArgs: string[],
): Promise<number> {
  const script = pkg?.scripts?.[scriptName]
  if (typeof script !== 'string') {
    ctx.stderr.write(`${pm}: missing script: ${scriptName}\n`)
    return 1
  }

  const pre = pkg?.scripts?.['pre' + scriptName]
  if (typeof pre === 'string') {
    const preStatus = await execInDir(ctx, targetDir, rootDir, pre)
    if (preStatus !== 0) return preStatus
  }

  const suffix = extraArgs.length ? ' ' + extraArgs.map(shellQuote).join(' ') : ''
  const status = await execInDir(ctx, targetDir, rootDir, script + suffix)
  if (status !== 0) return status

  const post = pkg?.scripts?.['post' + scriptName]
  if (typeof post === 'string') {
    return execInDir(ctx, targetDir, rootDir, post)
  }
  return 0
}

// ---------------------------------------------------------------------------
// JUnit XML -> CTRF 1.0.0 Converter (stand-alone)
// ---------------------------------------------------------------------------

type CtrfTest = {
  name: string
  status: 'passed' | 'failed' | 'skipped' | 'pending' | 'other'
  duration: number
  suite?: string
  message?: string
  trace?: string
  filePath?: string
}

type CtrfReport = {
  reportFormat: 'CTRF'
  specVersion: '1.0.0'
  results: {
    tool: { name: string }
    summary: {
      tests: number
      passed: number
      failed: number
      pending: number
      skipped: number
      other: number
      start: number
      stop: number
    }
    tests: CtrfTest[]
  }
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g,
    (match, entity: string) => {
      switch (entity) {
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'amp':
          return '&'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        default: {
          if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const code = Number.parseInt(entity.slice(2), 16)
            return Number.isFinite(code) ? String.fromCodePoint(code) : match
          }
          if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10)
            return Number.isFinite(code) ? String.fromCodePoint(code) : match
          }
          return match
        }
      }
    },
  )
}

function parseXmlAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let m: RegExpExecArray | null
  while ((m = re.exec(attrSource)) !== null) {
    attrs[m[1]!] = decodeXmlEntities(m[2] ?? m[3] ?? '')
  }
  return attrs
}

function extractXmlText(inner: string): string {
  const withoutCdata = inner.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  const stripped = withoutCdata.replace(/<[^>]+>/g, '')
  return decodeXmlEntities(stripped).trim()
}

type XmlNode = {
  tag: string
  attrs: Record<string, string>
  children: XmlNode[]
  text: string
}

function parseXml(xml: string): XmlNode[] {
  const cleaned = xml
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')

  const roots: XmlNode[] = []
  const stack: XmlNode[] = []
  let pos = 0

  while (pos < cleaned.length) {
    if (cleaned.startsWith('<![CDATA[', pos)) {
      const end = cleaned.indexOf(']]>', pos + 9)
      const data = end < 0 ? cleaned.slice(pos + 9) : cleaned.slice(pos + 9, end)
      if (stack.length > 0) stack[stack.length - 1]!.text += data
      pos = end < 0 ? cleaned.length : end + 3
      continue
    }

    const lt = cleaned.indexOf('<', pos)
    if (lt < 0) {
      const tail = decodeXmlEntities(cleaned.slice(pos))
      if (stack.length > 0) stack[stack.length - 1]!.text += tail
      break
    }

    if (lt > pos) {
      const chunk = decodeXmlEntities(cleaned.slice(pos, lt))
      if (stack.length > 0) stack[stack.length - 1]!.text += chunk
    }

    let gt = -1
    let quote: string | null = null
    for (let j = lt + 1; j < cleaned.length; j++) {
      const ch = cleaned[j]!
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        gt = j
        break
      }
    }
    if (gt < 0) break

    const tagContent = cleaned.slice(lt + 1, gt).trim()
    pos = gt + 1

    if (!tagContent) continue
    if (tagContent.startsWith('/')) {
      const closeName = tagContent.slice(1).trim()
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.tag === closeName) {
          stack.length = k
          break
        }
      }
      continue
    }

    const selfClosing = tagContent.endsWith('/')
    const body = selfClosing ? tagContent.slice(0, -1).trim() : tagContent
    const spaceIdx = body.search(/\s/)
    const tag = spaceIdx < 0 ? body : body.slice(0, spaceIdx)
    const attrStr = spaceIdx < 0 ? '' : body.slice(spaceIdx + 1)

    const node: XmlNode = {
      tag,
      attrs: parseXmlAttributes(attrStr),
      children: [],
      text: '',
    }

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node)
    } else {
      roots.push(node)
    }

    if (!selfClosing) {
      stack.push(node)
    }
  }

  return roots
}

function junitXmlToCtrf(xml: string, toolName: string, useSuiteName: boolean): CtrfReport {
  const roots = parseXml(xml)
  const tests: CtrfTest[] = []
  let earliestStart: number | null = null
  let totalDurationMs = 0

  function walk(node: XmlNode, suiteName: string | undefined): void {
    const tag = node.tag.toLowerCase()
    if (tag === 'testsuite') {
      const currentSuite = node.attrs.name || suiteName
      if (node.attrs.timestamp) {
        const parsed = Date.parse(node.attrs.timestamp)
        if (Number.isFinite(parsed) && (earliestStart === null || parsed < earliestStart)) {
          earliestStart = parsed
        }
      }
      for (const child of node.children) walk(child, currentSuite)
      return
    }
    if (tag === 'testcase') {
      const rawName = node.attrs.name ?? ''
      const suite = suiteName || node.attrs.classname || undefined
      const name =
        useSuiteName && suite && !rawName.startsWith(suite + ': ')
          ? `${suite}: ${rawName}`
          : rawName
      const timeSec = Number.parseFloat(node.attrs.time ?? '0')
      const duration = Number.isFinite(timeSec) ? Math.max(0, Math.round(timeSec * 1000)) : 0
      totalDurationMs += duration

      const failureNode = node.children.find(
        (c) => c.tag.toLowerCase() === 'failure' || c.tag.toLowerCase() === 'error',
      )
      const skippedNode = node.children.find((c) => c.tag.toLowerCase() === 'skipped')

      const entry: CtrfTest = {
        name,
        status: failureNode ? 'failed' : skippedNode ? 'skipped' : 'passed',
        duration,
      }
      if (suite) entry.suite = suite
      if (node.attrs.file) entry.filePath = node.attrs.file

      if (failureNode) {
        const msg = failureNode.attrs.message || failureNode.attrs.type
        if (msg) entry.message = msg
        const trace = extractXmlText(failureNode.text)
        if (trace) entry.trace = trace
      } else if (skippedNode) {
        const msg = skippedNode.attrs.message || extractXmlText(skippedNode.text)
        if (msg) entry.message = msg
      }

      tests.push(entry)
      return
    }
    for (const child of node.children) walk(child, suiteName)
  }

  for (const root of roots) walk(root, undefined)

  let passed = 0
  let failed = 0
  let skipped = 0
  let pending = 0
  let other = 0
  for (const t of tests) {
    if (t.status === 'passed') passed++
    else if (t.status === 'failed') failed++
    else if (t.status === 'skipped') skipped++
    else if (t.status === 'pending') pending++
    else other++
  }

  const start = earliestStart ?? Date.now()
  const stop = start + totalDurationMs

  return {
    reportFormat: 'CTRF',
    specVersion: '1.0.0',
    results: {
      tool: { name: toolName },
      summary: {
        tests: tests.length,
        passed,
        failed,
        pending,
        skipped,
        other,
        start,
        stop,
      },
      tests,
    },
  }
}

async function handleJunitToCtrf(ctx: Command.Context): Promise<number> {
  const args = ctx.args
  if (args[0] === '--version' || args[0] === '-v' || args[0] === '-V') {
    ctx.stdout.write('0.0.14\n')
    return 0
  }

  let xmlPath: string | undefined
  let outPath = 'ctrf/ctrf-report.json'
  let toolName = 'junit'
  let useSuiteName = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-o' || arg === '--output' || arg === '-f') {
      outPath = args[++i] ?? outPath
    } else if (arg.startsWith('--output=')) {
      outPath = arg.slice('--output='.length)
    } else if (arg.startsWith('-o=')) {
      outPath = arg.slice('-o='.length)
    } else if (arg === '-t' || arg === '--tool') {
      toolName = args[++i] ?? toolName
    } else if (arg.startsWith('--tool=')) {
      toolName = arg.slice('--tool='.length)
    } else if (arg.startsWith('-t=')) {
      toolName = arg.slice('-t='.length)
    } else if (arg === '--use-suite-name' || arg === '-u') {
      useSuiteName = true
    } else if (!arg.startsWith('-') && !xmlPath) {
      xmlPath = arg
    }
  }

  if (!xmlPath) {
    ctx.stderr.write('junit-to-ctrf: missing input XML path\n')
    return 1
  }

  const absXml = resolvePath(ctx.cwd, xmlPath)
  const xml = await readText(ctx.fs, absXml)
  if (xml === null) {
    ctx.stderr.write(`junit-to-ctrf: cannot read ${xmlPath}\n`)
    return 1
  }

  const report = junitXmlToCtrf(xml, toolName, useSuiteName)
  const absOut = resolvePath(ctx.cwd, outPath)
  await mkdirp(ctx.fs, parentOf(absOut))
  await ctx.fs.write(absOut, encode(JSON.stringify(report, null, 2) + '\n'))
  return 0
}

// ---------------------------------------------------------------------------
// tsc (TypeScript compiler shim / real tsc delegator)
// ---------------------------------------------------------------------------

function stripJsonComments(text: string): string {
  let out = ''
  let i = 0
  let inString = false
  while (i < text.length) {
    const ch = text[i]!
    if (inString) {
      out += ch
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1]!
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

async function collectTsFiles(
  fs: FileSystem,
  rootDir: string,
  includePatterns: string[] | undefined,
  excludePatterns: string[] | undefined,
): Promise<string[]> {
  const results: string[] = []
  const excludes = (excludePatterns ?? ['node_modules', 'dist', '.git']).map((p) =>
    globToRegExp(p.replace(/^\.\//, '').replace(/\/+$/, '')),
  )
  const includes = includePatterns?.map((p) => {
    const clean = p.replace(/^\.\//, '').replace(/\/+$/, '')
    return globToRegExp(clean.includes('*') ? clean : clean + '/**/*')
  })

  async function walk(relBase: string): Promise<void> {
    const abs = relBase ? resolvePath(rootDir, relBase) : rootDir
    const entries = await fs.list(abs).catch(() => [] as string[])
    for (const entry of entries) {
      if (entry === 'node_modules' || entry === '.git') continue
      const rel = relBase ? relBase + '/' + entry : entry
      if (excludes.some((re) => re.test(rel) || re.test(entry))) continue
      const full = resolvePath(rootDir, rel)
      const st = await fs.stat(full).catch(() => null)
      if (!st) continue
      if (st.kind === 'directory') {
        await walk(rel)
      } else if (
        st.kind === 'file' &&
        /\.(?:ts|mts|cts)$/.test(entry) &&
        !entry.endsWith('.d.ts')
      ) {
        if (!includes || includes.some((re) => re.test(rel))) {
          results.push(full)
        }
      }
    }
  }

  await walk('')
  return results.sort()
}

async function handleTsc(deps: ToolchainDeps, ctx: Command.Context): Promise<number> {
  const args = ctx.args
  if (args[0] === '--version' || args[0] === '-v') {
    ctx.stdout.write('Version 5.8.3\n')
    return 0
  }

  // Prefer real TypeScript compiler if present on ctx.fs
  const localTsc = await findBinUpwards(ctx.fs, ctx.cwd, 'node_modules/typescript/bin/tsc')
  if (localTsc) {
    return deps.runNode(ctx, [localTsc, ...args])
  }
  if (await isFile(ctx.fs, '/opt/typescript/bin/tsc')) {
    return deps.runNode(ctx, ['/opt/typescript/bin/tsc', ...args])
  }

  // Pure-TS fallback: parse flags & syntax-check files
  let projectArg: string | undefined
  let outDirFlag: string | undefined
  let noEmit = false
  const explicitFiles: string[] = []

  const flagsWithValue = new Set([
    '-p',
    '--project',
    '--outDir',
    '--rootDir',
    '--target',
    '-t',
    '--module',
    '-m',
    '--moduleResolution',
    '--jsx',
    '--lib',
    '--types',
    '--tsBuildInfoFile',
  ])

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--noEmit') {
      noEmit = true
    } else if (arg === '-p' || arg === '--project') {
      projectArg = args[++i]
    } else if (arg.startsWith('--project=')) {
      projectArg = arg.slice('--project='.length)
    } else if (arg === '--outDir') {
      outDirFlag = args[++i]
    } else if (arg.startsWith('--outDir=')) {
      outDirFlag = arg.slice('--outDir='.length)
    } else if (flagsWithValue.has(arg)) {
      i++
    } else if (!arg.startsWith('-')) {
      explicitFiles.push(resolvePath(ctx.cwd, arg))
    }
  }

  let filesToCheck: string[] = []
  let configDir = ctx.cwd
  let configOutDir = outDirFlag

  if (explicitFiles.length > 0) {
    filesToCheck = explicitFiles
  } else {
    let tsconfigPath = resolvePath(ctx.cwd, 'tsconfig.json')
    if (projectArg) {
      const resolvedProj = resolvePath(ctx.cwd, projectArg)
      tsconfigPath = (await isDir(ctx.fs, resolvedProj))
        ? resolvePath(resolvedProj, 'tsconfig.json')
        : resolvedProj
    }
    configDir = parentOf(tsconfigPath)
    const rawConfig = await readText(ctx.fs, tsconfigPath)
    let include: string[] | undefined
    let exclude: string[] | undefined
    let filesList: string[] | undefined

    if (rawConfig !== null) {
      try {
        const parsed = JSON.parse(stripJsonComments(rawConfig)) as {
          files?: string[]
          include?: string[]
          exclude?: string[]
          compilerOptions?: { noEmit?: boolean; outDir?: string }
        }
        if (parsed.compilerOptions?.noEmit) noEmit = true
        if (!configOutDir && parsed.compilerOptions?.outDir) {
          configOutDir = parsed.compilerOptions.outDir
        }
        if (Array.isArray(parsed.files)) filesList = parsed.files
        if (Array.isArray(parsed.include)) include = parsed.include
        if (Array.isArray(parsed.exclude)) exclude = parsed.exclude
      } catch (err) {
        ctx.stderr.write(
          `${tsconfigPath}: error TS5014: Failed to parse tsconfig: ${err instanceof Error ? err.message : String(err)}\n`,
        )
        return 2
      }
    } else if (projectArg) {
      ctx.stderr.write(`error TS5058: The specified path does not exist: '${projectArg}'.\n`)
      return 2
    }

    if (filesList && filesList.length > 0) {
      filesToCheck = filesList.map((f) => resolvePath(configDir, f))
    } else {
      filesToCheck = await collectTsFiles(ctx.fs, configDir, include, exclude)
    }
  }

  let errors = 0
  for (const filePath of filesToCheck) {
    const source = await readText(ctx.fs, filePath)
    if (source === null) {
      ctx.stderr.write(`error TS6053: File '${filePath}' not found.\n`)
      errors++
      continue
    }
    try {
      const js = /\.(?:ts|mts|cts)$/.test(filePath) ? stripTypeScript(source) : source
      checkSyntax(js)
      if (!noEmit && configOutDir) {
        const rel = filePath.startsWith(configDir + '/')
          ? filePath.slice(configDir.length + 1)
          : baseOf(filePath)
        const outPath = resolvePath(
          resolvePath(configDir, configOutDir),
          rel.replace(/\.(?:ts|mts|cts)$/, '.js'),
        )
        await mkdirp(ctx.fs, parentOf(outPath))
        await ctx.fs.write(outPath, encode(js))
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      ctx.stderr.write(`${filePath}: error TS1005: ${msg}\n`)
      errors++
    }
  }

  return errors > 0 ? 2 : 0
}

// ---------------------------------------------------------------------------
// vite (pure-TS production bundler for dist/index.html + dist/assets/index.js)
// ---------------------------------------------------------------------------

async function resolveModuleFile(
  fs: FileSystem,
  fromDir: string,
  specifier: string,
): Promise<string | null> {
  const base = resolvePath(fromDir, specifier)
  const candidates = [
    base,
    base + '.ts',
    base + '.tsx',
    base + '.js',
    base + '.mjs',
    base + '.jsx',
    base + '/index.ts',
    base + '/index.tsx',
    base + '/index.js',
    base + '/index.mjs',
  ]
  for (const c of candidates) {
    if (await isFile(fs, c)) return c
  }
  return null
}

async function bundleEntry(
  fs: FileSystem,
  entryPath: string,
): Promise<{ js: string; css: string }> {
  const visited = new Set<string>()
  const chunks: string[] = []
  const cssChunks: string[] = []

  async function processFile(filePath: string): Promise<void> {
    const norm = normalize(filePath)
    if (visited.has(norm)) return
    visited.add(norm)

    const raw = await readText(fs, norm)
    if (raw === null) return

    if (norm.endsWith('.css')) {
      cssChunks.push(raw)
      return
    }

    let code = /\.(?:ts|tsx|mts|cts)$/.test(norm) ? stripTypeScript(raw) : raw
    const dir = parentOf(norm)

    const relImports: string[] = []
    const importRe = /^\s*import\s+(?:[^\n;]*?\s+from\s+)?['"](\.[^'"]+)['"]\s*;?\s*$/gm
    let m: RegExpExecArray | null
    while ((m = importRe.exec(code)) !== null) {
      relImports.push(m[1]!)
    }

    const exportFromRe = /^\s*export\s+(?:\*|\{[^}]*\})\s+from\s+['"](\.[^'"]+)['"]\s*;?\s*$/gm
    while ((m = exportFromRe.exec(code)) !== null) {
      relImports.push(m[1]!)
    }

    for (const spec of relImports) {
      const target = await resolveModuleFile(fs, dir, spec)
      if (target) await processFile(target)
    }

    code = code
      .replace(importRe, '')
      .replace(exportFromRe, '')
      .replace(/^\s*export\s+default\s+/gm, '')
      .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '')
      .replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '')
      .trim()

    if (code) {
      chunks.push(`// ${norm}\n${code}`)
    }
  }

  await processFile(entryPath)
  return {
    js: chunks.join('\n\n') + (chunks.length ? '\n' : ''),
    css: cssChunks.join('\n\n') + (cssChunks.length ? '\n' : ''),
  }
}

async function copyDirRecursive(fs: FileSystem, srcDir: string, dstDir: string): Promise<void> {
  if (!(await isDir(fs, srcDir))) return
  await mkdirp(fs, dstDir)
  const entries = await fs.list(srcDir).catch(() => [] as string[])
  for (const entry of entries) {
    const src = resolvePath(srcDir, entry)
    const dst = resolvePath(dstDir, entry)
    const st = await fs.stat(src).catch(() => null)
    if (!st) continue
    if (st.kind === 'directory') {
      await copyDirRecursive(fs, src, dst)
    } else if (st.kind === 'file') {
      await fs.write(dst, await fs.read(src))
    }
  }
}

async function handleVite(ctx: Command.Context): Promise<number> {
  const args = ctx.args
  if (args[0] === '--version' || args[0] === '-v') {
    ctx.stdout.write('vite/5.4.0\n')
    return 0
  }

  const sub = args[0]
  if (sub !== 'build') {
    if (!sub || sub === '--help' || sub === '-h') {
      ctx.stdout.write('vite/5.4.0\nUsage: vite build [root] [--outDir dir] [--base path]\n')
      return 0
    }
    ctx.stderr.write(`vite: unsupported subcommand in virtual workspace: ${sub}\n`)
    return 1
  }

  let rootDir = ctx.cwd
  let outDirName = 'dist'
  let base = '/'

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--outDir') {
      outDirName = args[++i] ?? outDirName
    } else if (arg.startsWith('--outDir=')) {
      outDirName = arg.slice('--outDir='.length)
    } else if (arg === '--base') {
      base = args[++i] ?? base
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length)
    } else if (arg === '--mode' || arg === '-m' || arg === '--config' || arg === '-c') {
      i++
    } else if (!arg.startsWith('-')) {
      rootDir = resolvePath(ctx.cwd, arg)
    }
  }

  if (!base.endsWith('/')) base += '/'

  const startMs = Date.now()
  const outDir = resolvePath(rootDir, outDirName)
  const assetsDir = resolvePath(outDir, 'assets')
  const indexHtmlPath = resolvePath(rootDir, 'index.html')
  let html = await readText(ctx.fs, indexHtmlPath)

  const entryPaths: string[] = []
  if (html !== null) {
    const scriptRe = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi
    let m: RegExpExecArray | null
    while ((m = scriptRe.exec(html)) !== null) {
      const src = m[1]!
      if (/^https?:\/\//i.test(src)) continue
      const cleanSrc = src.startsWith('/') ? src.slice(1) : src
      const resolved = await resolveModuleFile(ctx.fs, rootDir, cleanSrc)
      if (resolved) entryPaths.push(resolved)
    }
  } else {
    const fallbackEntries = ['src/main.ts', 'src/main.js', 'src/index.ts', 'src/index.js']
    for (const candidate of fallbackEntries) {
      const full = resolvePath(rootDir, candidate)
      if (await isFile(ctx.fs, full)) {
        entryPaths.push(full)
        break
      }
    }
    if (!entryPaths.length) {
      ctx.stderr.write(`vite build: could not find index.html or entry file in ${rootDir}\n`)
      return 1
    }
    html =
      '<!DOCTYPE html>\n<html>\n<head>\n  <meta charset="UTF-8" />\n</head>\n<body>\n  <div id="root"></div>\n</body>\n</html>\n'
  }

  const allJs: string[] = []
  const allCss: string[] = []
  for (const entry of entryPaths) {
    const bundled = await bundleEntry(ctx.fs, entry)
    if (bundled.js) allJs.push(bundled.js)
    if (bundled.css) allCss.push(bundled.css)
  }

  const cssLinkRe = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi
  let linkMatch: RegExpExecArray | null
  while ((linkMatch = cssLinkRe.exec(html)) !== null) {
    const href = linkMatch[1]!
    if (/^https?:\/\//i.test(href)) continue
    const cleanHref = href.startsWith('/') ? href.slice(1) : href
    const cssText = await readText(ctx.fs, resolvePath(rootDir, cleanHref))
    if (cssText !== null) allCss.push(cssText)
  }

  await mkdirp(ctx.fs, assetsDir)
  await copyDirRecursive(ctx.fs, resolvePath(rootDir, 'public'), outDir)

  const jsBundle = allJs.join('\n')
  const jsOutPath = resolvePath(assetsDir, 'index.js')
  await ctx.fs.write(jsOutPath, encode(jsBundle))

  const cssBundle = allCss.join('\n')
  let hasCss = false
  if (cssBundle.trim().length > 0) {
    hasCss = true
    await ctx.fs.write(resolvePath(assetsDir, 'index.css'), encode(cssBundle))
  }

  const scriptTag = `<script type="module" crossorigin src="${base}assets/index.js"></script>`
  const cssTag = `<link rel="stylesheet" crossorigin href="${base}assets/index.css">`

  let replacedScript = false
  let transformedHtml = html.replace(
    /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>/gi,
    (full, src: string) => {
      if (/^https?:\/\//i.test(src)) return full
      if (!replacedScript) {
        replacedScript = true
        return scriptTag
      }
      return ''
    },
  )

  if (!replacedScript) {
    if (transformedHtml.includes('</body>')) {
      transformedHtml = transformedHtml.replace('</body>', `  ${scriptTag}\n</body>`)
    } else {
      transformedHtml += `\n${scriptTag}\n`
    }
  }

  if (hasCss) {
    transformedHtml = transformedHtml.replace(cssLinkRe, (full, href: string) =>
      /^https?:\/\//i.test(href) ? full : '',
    )
    if (transformedHtml.includes('</head>')) {
      transformedHtml = transformedHtml.replace('</head>', `  ${cssTag}\n</head>`)
    } else {
      transformedHtml = `${cssTag}\n` + transformedHtml
    }
  }

  await ctx.fs.write(resolvePath(outDir, 'index.html'), encode(transformedHtml))

  const elapsed = Date.now() - startMs
  ctx.stdout.write(
    `vite v5.4.0 building for production...\n` +
      `${outDirName}/index.html\n` +
      `${outDirName}/assets/index.js\n` +
      (hasCss ? `${outDirName}/assets/index.css\n` : '') +
      `✓ built in ${elapsed}ms\n`,
  )
  return 0
}

// ---------------------------------------------------------------------------
// Public exports
// ---------------------------------------------------------------------------

export function commands(deps: ToolchainDeps): Record<string, Command.Handler> {
  const npmHandler = createPmHandler('npm', deps)
  const pnpmHandler = createPmHandler('pnpm', deps)
  const yarnHandler = createPmHandler('yarn', deps)

  const corepackHandler: Command.Handler = async (ctx) => {
    const args = ctx.args
    if (!args.length || args[0] === '--version' || args[0] === '-v') {
      ctx.stdout.write('0.31.0\n')
      return 0
    }
    const sub = args[0]
    if (
      sub === 'enable' ||
      sub === 'disable' ||
      sub === 'prepare' ||
      sub === 'use' ||
      sub === 'up'
    ) {
      return 0
    }
    if (sub === 'pnpm') {
      return pnpmHandler({ ...ctx, args: args.slice(1), name: 'pnpm' })
    }
    if (sub === 'yarn') {
      return yarnHandler({ ...ctx, args: args.slice(1), name: 'yarn' })
    }
    if (sub === 'npm') {
      return npmHandler({ ...ctx, args: args.slice(1), name: 'npm' })
    }
    ctx.stderr.write(`corepack: unsupported command: ${sub}\n`)
    return 1
  }

  const bunxHandler: Command.Handler = async (ctx) => {
    const args = ctx.args.slice()
    while (args[0] === '-y' || args[0] === '--yes' || args[0] === '--bun') {
      args.shift()
    }
    if (!args.length) return 0
    if (args[0] === '--version' || args[0] === '-v') {
      ctx.stdout.write('1.2.15\n')
      return 0
    }
    const rawBin = args[0]!
    const rest = args.slice(1)

    let binName = rawBin
    if (binName.startsWith('@')) {
      const slash = binName.indexOf('/')
      if (slash > 0) {
        const afterSlash = binName.slice(slash + 1)
        const at = afterSlash.indexOf('@')
        binName = at >= 0 ? afterSlash.slice(0, at) : afterSlash
      }
    } else {
      const at = binName.indexOf('@')
      if (at > 0) binName = binName.slice(0, at)
    }

    const binPath = await findBinUpwards(ctx.fs, ctx.cwd, 'node_modules/.bin/' + binName)
    if (binPath) {
      const content = await readText(ctx.fs, binPath)
      if (content !== null && !isShellScript(content)) {
        return deps.runNode(ctx, [binPath, ...rest])
      }
      const ran = await ctx.exec([shellQuote(binPath), ...rest.map(shellQuote)].join(' '))
      if (ran.stdout) ctx.stdout.write(ran.stdout)
      return ran.status
    }

    const ran = await ctx.exec([shellQuote(binName), ...rest.map(shellQuote)].join(' '))
    if (ran.stdout) ctx.stdout.write(ran.stdout)
    return ran.status
  }

  const tsxHandler: Command.Handler = (ctx) => deps.runNode(ctx, ctx.args)

  return {
    corepack: corepackHandler,
    npm: npmHandler,
    pnpm: pnpmHandler,
    yarn: yarnHandler,
    bunx: bunxHandler,
    tsx: tsxHandler,
    'junit-to-ctrf': handleJunitToCtrf,
    tsc: (ctx) => handleTsc(deps, ctx),
    vite: handleVite,
  }
}
