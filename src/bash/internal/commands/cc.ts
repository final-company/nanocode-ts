import * as Cc from '../../Cc.ts'
import type { FileSystem } from '../../FileSystem.ts'
import { decode, encode, parentOf } from '../Fs.ts'
import { CommandError, type CommandHandler } from '../Shell.ts'
import { mkdirs } from './files.ts'

const WS_PREFIX = '__ws'
const WS_CWD_PREFIX = '__ws_cwd'

const CXA_STUB_SOURCE = [
  '#include <stdlib.h>',
  '#include <stdio.h>',
  'extern "C" {',
  '  void* __cxa_allocate_exception(size_t n) { return malloc(n ? n : 1); }',
  '  void __cxa_free_exception(void* p) { free(p); }',
  '  void __cxa_throw(void* p, void* t, void (*d)(void*)) {',
  '    (void)p; (void)t; (void)d;',
  '    fputs("terminate called after throwing an exception\\n", stderr);',
  '    abort();',
  '  }',
  '  void* __cxa_begin_catch(void* p) { return p; }',
  '  void __cxa_end_catch(void) {}',
  '  void __cxa_rethrow(void) { abort(); }',
  '}',
  '',
].join('\n')

const IGNORED_FLAGS = new Set([
  '-fPIC',
  '-fPIE',
  '-fno-plt',
  '-fpic',
  '-fpie',
  '-funroll-loops',
  '-g',
  '-g0',
  '-g1',
  '-g2',
  '-g3',
  '-ggdb',
  '-ggdb3',
  '-gsplit-dwarf',
  '-m32',
  '-m64',
  '-mavx',
  '-mavx2',
  '-mfma',
  '-msse',
  '-msse2',
  '-msse3',
  '-msse4',
  '-msse4.1',
  '-msse4.2',
  '-no-pie',
  '-pie',
  '-pthread',
  '-rdynamic',
  '-static',
  '-static-libgcc',
  '-static-libstdc++',
])

const IGNORED_LIBS = new Set(['atomic', 'dl', 'gcc_s', 'nsl', 'pthread', 'resolv', 'rt', 'util'])

const IGNORED_PREFIXES = ['-gdwarf-', '-march=', '-mcpu=', '-mtune=']

const WL_IGNORED_SINGLE = new Set([
  '-(',
  '-)',
  '--allow-shlib-undefined',
  '--as-needed',
  '--copy-dt-needed-entries',
  '--disable-new-dtags',
  '--eh-frame-hdr',
  '--enable-new-dtags',
  '--end-group',
  '--no-allow-shlib-undefined',
  '--no-as-needed',
  '--no-copy-dt-needed-entries',
  '--no-relax',
  '--no-undefined',
  '--relax',
  '--sort-common',
  '--start-group',
  '-Bdynamic',
  '-Bstatic',
])

const WL_IGNORED_PAIR = new Set([
  '--dynamic-list',
  '--hash-style',
  '--rpath',
  '--rpath-link',
  '--version-script',
  '-rpath',
  '-rpath-link',
  '-z',
])

const WL_IGNORED_PREFIXES = [
  '--dynamic-list=',
  '--hash-style=',
  '--rpath-link=',
  '--rpath=',
  '--version-script=',
  '-rpath-link=',
  '-rpath=',
  '-z',
]

const VALUE_FLAGS = new Set([
  '-D',
  '-I',
  '-L',
  '-MF',
  '-MQ',
  '-MT',
  '-U',
  '-Xclang',
  '-Xlinker',
  '-idirafter',
  '-imacros',
  '-include',
  '-iprefix',
  '-iquote',
  '-isysroot',
  '-isystem',
  '-l',
  '-o',
  '-x',
])

const PATH_VALUE_FLAGS = new Set([
  '-I',
  '-L',
  '-MF',
  '-idirafter',
  '-imacros',
  '-include',
  '-iquote',
  '-isystem',
  '-o',
])

const PATH_PREFIX_FLAGS = [
  '-idirafter',
  '-imacros',
  '-include',
  '-isystem',
  '-iquote',
  '-MF',
  '-I',
  '-L',
  '-o',
]

const SOURCE_FILE_RE = /\.(c|cc|cpp|cxx|C)$/
const CPP_FILE_RE = /\.(cc|cpp|cxx|C|hh|hpp|hxx)$/
const SOURCE_INCLUDE_RE = /#\s*include\s*["<][^">]*\.(c|cc|cpp|cxx|C)[">]/

const MAX_MOUNT_BYTES = 32 * 1024 * 1024
const MAX_MOUNT_FILES = 4000

let defaultCxaStubCache: Promise<Uint8Array | undefined> | undefined
const customCxaStubCache = new WeakMap<Cc.Runner, Promise<Uint8Array | undefined>>()

function wsPath(absolute: string): string {
  return '/' + WS_PREFIX + (absolute.startsWith('/') ? absolute : '/' + absolute)
}

function unwsText(text: string): string {
  return text
    .replaceAll('/' + WS_CWD_PREFIX + '/', '')
    .replaceAll(WS_CWD_PREFIX + '/', '')
    .replaceAll('/' + WS_PREFIX + '/', '/')
    .replaceAll(WS_PREFIX + '/', '/')
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function filterWlArg(arg: string): string | undefined {
  const parts = arg.slice(4).split(',')
  const kept: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (!part) continue
    if (WL_IGNORED_SINGLE.has(part)) continue
    if (WL_IGNORED_PAIR.has(part)) {
      i++
      continue
    }
    if (WL_IGNORED_PREFIXES.some((prefix) => part.startsWith(prefix))) continue
    kept.push(part)
  }
  return kept.length ? '-Wl,' + kept.join(',') : undefined
}

function isWasmBinary(data: Uint8Array): boolean {
  return (
    data.length >= 4 && data[0] === 0 && data[1] === 0x61 && data[2] === 0x73 && data[3] === 0x6d
  )
}

type MountFilter = {
  exclude?: ReadonlySet<string>
  skipObjects?: boolean
  skipWasm?: boolean
}

async function mountPath(
  fs: FileSystem,
  absolute: string,
  into: Map<string, Uint8Array>,
  budget: { bytes: number; files: number },
  depth: number,
  filter?: MountFilter,
): Promise<void> {
  if (budget.files >= MAX_MOUNT_FILES || budget.bytes >= MAX_MOUNT_BYTES) return
  if (filter?.exclude?.has(absolute)) return
  const key = WS_PREFIX + (absolute.startsWith('/') ? absolute : '/' + absolute)
  if (into.has(key)) return
  const info = await fs.stat(absolute).catch(() => null)
  if (!info) return
  if (info.kind === 'file') {
    if (filter?.skipObjects && /\.(o|a|d|wasm)$/.test(absolute)) return
    if (filter?.skipWasm && /\.(d|wasm)$/.test(absolute)) return
    if (budget.bytes + info.size > MAX_MOUNT_BYTES) return
    const data = await fs.read(absolute).catch(() => null)
    if (!data) return
    if ((filter?.skipObjects || filter?.skipWasm) && isWasmBinary(data)) return
    into.set(key, data)
    budget.files++
    budget.bytes += data.length
    return
  }
  if (info.kind === 'directory' && depth > 0) {
    const entries = await fs.list(absolute).catch(() => [])
    for (const entry of entries) {
      if (entry === '.git' || entry === 'node_modules' || entry === '__pycache__') continue
      await mountPath(
        fs,
        (absolute === '/' ? '' : absolute) + '/' + entry,
        into,
        budget,
        depth - 1,
        filter,
      )
    }
  }
}

async function getCxaStub(
  run: Cc.Runner,
  isDefaultRunner: boolean,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  const cached = isDefaultRunner ? defaultCxaStubCache : customCxaStubCache.get(run)
  if (cached) return cached
  const promise = (async () => {
    const result = await run(
      {
        args: ['-c', '-O2', '-x', 'c++', '__cxa_stub.cc', '-o', '__cxa_stub.o'],
        files: [['__cxa_stub.cc', encode(CXA_STUB_SOURCE)]],
        tool: 'clang++',
      },
      signal,
    )
    if (result.exitCode !== 0) return undefined
    return result.files.find(([path]) => path === '__cxa_stub.o')?.[1]
  })().catch(() => {
    if (isDefaultRunner) defaultCxaStubCache = undefined
    else customCxaStubCache.delete(run)
    return undefined
  })
  if (isDefaultRunner) defaultCxaStubCache = promise
  else customCxaStubCache.set(run, promise)
  return promise
}

function defaultObjectName(sourcePath: string, suffix: string): string {
  const base = sourcePath.split('/').pop() ?? sourcePath
  const dot = base.lastIndexOf('.')
  return (dot > 0 ? base.slice(0, dot) : base) + suffix
}

function makeRunner(options?: Cc.Options): { isDefault: boolean; runner: Cc.Runner } {
  if (options?.run) {
    return { isDefault: false, runner: Cc.withCache(options.run, options.cache) }
  }
  if (options?.cache === false) {
    return { isDefault: false, runner: (req) => Cc.runLocal(req, { cache: false }) }
  }
  if (typeof options?.cache === 'object' && options.cache !== null) {
    return {
      isDefault: false,
      runner: Cc.withCache((req) => Cc.runLocal(req, { cache: false }), options.cache),
    }
  }
  return { isDefault: true, runner: (req) => Cc.runLocal(req) }
}

function cwdRelativePath(absolute: string, cwd: string): string {
  const prefix = cwd === '/' ? '/' : cwd + '/'
  if (absolute === cwd) return '/' + WS_CWD_PREFIX
  if (absolute.startsWith(prefix)) return '/' + WS_CWD_PREFIX + '/' + absolute.slice(prefix.length)
  return wsPath(absolute)
}

function cwdRelativeKey(wsKey: string, cwd: string): string {
  const abs = '/' + wsKey.slice(WS_PREFIX.length + 1)
  const prefix = cwd === '/' ? '/' : cwd + '/'
  if (abs.startsWith(prefix)) return WS_CWD_PREFIX + '/' + abs.slice(prefix.length)
  return wsKey
}

type ParsedFlag =
  | { kind: 'compile'; args: string[] }
  | { kind: 'compile-path'; flag: string; attached: boolean; resolved: string }
  | { kind: 'link'; args: string[] }
  | { kind: 'link-path'; flag: string; attached: boolean; resolved: string }
  | { kind: 'both'; args: string[] }
  | { kind: 'input'; resolved: string; isSource: boolean }

function createCompilerHandler(
  tool: 'clang' | 'clang++',
  runnerInfo: { isDefault: boolean; runner: Cc.Runner },
  options?: Cc.Options,
): CommandHandler {
  return async (ctx) => {
    if (options?.unavailable) throw new CommandError(options.unavailable, 1)
    const args = ctx.args
    if (!args.length) {
      ctx.stderr.write(ctx.name + ': error: no input files\n')
      return 1
    }
    if (args.length === 1 && (args[0] === '--version' || args[0] === '-v')) {
      ctx.stdout.write(
        'clang version 22.0.0 (nanocode-ts wasm32-wasip1)\nTarget: wasm32-unknown-wasip1\n',
      )
      return 0
    }
    if (args.length === 1 && args[0] === '-dumpmachine') {
      ctx.stdout.write('wasm32-unknown-wasip1\n')
      return 0
    }
    if (args.length === 1 && args[0] === '-dumpversion') {
      ctx.stdout.write('22.0.0\n')
      return 0
    }

    let compileOnly = false
    let asmOnly = false
    let preprocessOnly = false
    let syntaxOnly = false
    let nostdlib = false
    let hasOutput = false
    let explicitOutput: string | undefined
    let depFile: string | undefined
    let writesDeps = false
    let usesStdin = false
    let hasExplicitLang = false
    let hasUnsafeDecompFlag = false
    const translated: string[] = []
    const parsed: ParsedFlag[] = []
    const mountDirs = new Set<string>([ctx.cwd])
    const mountFiles = new Set<string>()
    const inputs: string[] = []
    const sourceInputs: string[] = []
    let cppInputs = tool === 'clang++'

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (IGNORED_FLAGS.has(arg) || IGNORED_PREFIXES.some((p) => arg.startsWith(p))) continue
      if (arg.startsWith('-l') && arg.length > 2 && IGNORED_LIBS.has(arg.slice(2))) continue
      if (arg.startsWith('-Wl,')) {
        const filtered = filterWlArg(arg)
        if (filtered) {
          translated.push(filtered)
          parsed.push({ kind: 'link', args: [filtered] })
        }
        continue
      }
      if (arg === '-c') {
        compileOnly = true
        translated.push(arg)
        continue
      }
      if (arg === '-S') {
        asmOnly = true
        translated.push(arg)
        continue
      }
      if (arg === '-E' || arg === '-M' || arg === '-MM') {
        preprocessOnly = true
        translated.push(arg)
        continue
      }
      if (arg === '-MD' || arg === '-MMD') {
        writesDeps = true
        translated.push(arg)
        parsed.push({ kind: 'compile', args: [arg] })
        continue
      }
      if (arg === '-fsyntax-only') {
        syntaxOnly = true
        translated.push(arg)
        continue
      }
      if (arg === '-nostdlib' || arg === '-nostartfiles' || arg === '-nodefaultlibs') {
        nostdlib = true
        translated.push(arg)
        parsed.push({ kind: 'link', args: [arg] })
        continue
      }
      if (arg === '-ffreestanding') {
        nostdlib = true
        translated.push(arg)
        parsed.push({ kind: 'both', args: [arg] })
        continue
      }
      if (
        arg === '-flto' ||
        arg.startsWith('-flto=') ||
        arg === '-save-temps' ||
        arg.startsWith('-save-temps=') ||
        arg === '-emit-llvm' ||
        arg === '--'
      ) {
        hasUnsafeDecompFlag = true
        translated.push(arg)
        parsed.push({ kind: 'both', args: [arg] })
        continue
      }
      if (arg === '-') {
        usesStdin = true
        translated.push('-')
        continue
      }
      if (VALUE_FLAGS.has(arg)) {
        const next = args[++i]
        if (next === undefined) {
          translated.push(arg)
          continue
        }
        if (arg === '-l') {
          if (IGNORED_LIBS.has(next)) continue
          translated.push(arg, next)
          parsed.push({ kind: 'link', args: [arg, next] })
          continue
        }
        if (arg === '-x') {
          hasExplicitLang = true
          translated.push(arg, next)
          parsed.push({ kind: 'compile', args: [arg, next] })
          continue
        }
        if (arg === '-Xlinker') {
          translated.push(arg, next)
          parsed.push({ kind: 'link', args: [arg, next] })
          continue
        }
        if (PATH_VALUE_FLAGS.has(arg)) {
          if (arg === '-o' && next === '-') {
            hasOutput = true
            translated.push('-o', '-')
            continue
          }
          const resolved = ctx.resolve(next)
          if (arg === '-o') {
            hasOutput = true
            explicitOutput = resolved
          } else if (arg === '-MF') {
            writesDeps = true
            depFile = resolved
          } else if (arg === '-include' || arg === '-imacros') {
            mountFiles.add(resolved)
            mountDirs.add(parentOf(resolved))
            parsed.push({ kind: 'compile-path', flag: arg, attached: false, resolved })
          } else if (arg === '-L') {
            mountDirs.add(resolved)
            parsed.push({ kind: 'link-path', flag: arg, attached: false, resolved })
          } else {
            mountDirs.add(resolved)
            parsed.push({ kind: 'compile-path', flag: arg, attached: false, resolved })
          }
          translated.push(arg, wsPath(resolved))
        } else {
          translated.push(arg, next)
          parsed.push({ kind: 'compile', args: [arg, next] })
        }
        continue
      }

      let matchedPrefix = false
      for (const prefix of PATH_PREFIX_FLAGS) {
        if (arg.startsWith(prefix) && arg.length > prefix.length) {
          const val = arg.slice(prefix.length)
          if (prefix === '-o' && val === '-') {
            hasOutput = true
            translated.push('-o-')
          } else {
            const resolved = ctx.resolve(val)
            if (prefix === '-o') {
              hasOutput = true
              explicitOutput = resolved
            } else if (prefix === '-MF') {
              writesDeps = true
              depFile = resolved
            } else if (prefix === '-include' || prefix === '-imacros') {
              mountFiles.add(resolved)
              mountDirs.add(parentOf(resolved))
              parsed.push({ kind: 'compile-path', flag: prefix, attached: true, resolved })
            } else if (prefix === '-L') {
              mountDirs.add(resolved)
              parsed.push({ kind: 'link-path', flag: prefix, attached: true, resolved })
            } else {
              mountDirs.add(resolved)
              parsed.push({ kind: 'compile-path', flag: prefix, attached: true, resolved })
            }
            translated.push(prefix + wsPath(resolved))
          }
          matchedPrefix = true
          break
        }
      }
      if (matchedPrefix) continue

      if (arg.startsWith('-')) {
        translated.push(arg)
        if (arg.startsWith('-l') || arg === '-s') parsed.push({ kind: 'link', args: [arg] })
        else if (arg.startsWith('-O') || arg.startsWith('-std='))
          parsed.push({ kind: 'both', args: [arg] })
        else parsed.push({ kind: 'compile', args: [arg] })
        continue
      }

      const resolved = ctx.resolve(arg)
      inputs.push(resolved)
      const isSource = SOURCE_FILE_RE.test(resolved)
      if (isSource) sourceInputs.push(resolved)
      mountFiles.add(resolved)
      mountDirs.add(parentOf(resolved))
      if (CPP_FILE_RE.test(resolved)) cppInputs = true
      translated.push(wsPath(resolved))
      parsed.push({ kind: 'input', resolved, isSource })
    }

    const isLinking = !compileOnly && !asmOnly && !preprocessOnly && !syntaxOnly
    if (!hasOutput && !preprocessOnly && !syntaxOnly) {
      if ((compileOnly || asmOnly) && inputs.length === 1) {
        const outName = defaultObjectName(inputs[0]!, asmOnly ? '.s' : '.o')
        explicitOutput = ctx.resolve(outName)
        translated.push('-o', wsPath(explicitOutput))
      } else if (isLinking) {
        explicitOutput = ctx.resolve('a.out')
        translated.push('-o', wsPath(explicitOutput))
      }
    }

    const { isDefault, runner } = runnerInfo

    const mounted = new Map<string, Uint8Array>()
    const budget = { bytes: 0, files: 0 }
    for (const file of mountFiles) await mountPath(ctx.fs, file, mounted, budget, 0)
    const excludeOutputs = new Set<string>()
    if (explicitOutput && !mountFiles.has(explicitOutput)) excludeOutputs.add(explicitOutput)
    if (depFile && !mountFiles.has(depFile)) excludeOutputs.add(depFile)
    const dirFilter: MountFilter = {
      exclude: excludeOutputs,
      skipObjects: !isLinking,
      skipWasm: true,
    }
    for (const dir of mountDirs) {
      if (dir === '/' || dir === '/usr') continue
      await mountPath(ctx.fs, dir, mounted, budget, dir === '/tmp' ? 1 : 6, dirFilter)
    }

    const writeOutputs = async (
      resultFiles: readonly (readonly [string, Uint8Array])[],
      beforeMap: ReadonlyMap<string, Uint8Array>,
      markExecutable: boolean,
    ) => {
      for (const [relPath, bytes] of resultFiles) {
        if (!relPath.startsWith(WS_PREFIX + '/')) continue
        const before = beforeMap.get(relPath)
        if (before && sameBytes(before, bytes)) continue
        const dest = '/' + relPath.slice(WS_PREFIX.length + 1)
        await mkdirs(ctx.fs, parentOf(dest))
        const finalBytes =
          writesDeps && (dest === depFile || dest.endsWith('.d'))
            ? encode(unwsText(decode(bytes)))
            : bytes
        await ctx.fs.write(dest, finalBytes)
        if (
          markExecutable &&
          ctx.fs.chmod &&
          (dest === explicitOutput ||
            (finalBytes.length >= 4 &&
              finalBytes[0] === 0 &&
              finalBytes[1] === 0x61 &&
              finalBytes[2] === 0x73 &&
              finalBytes[3] === 0x6d))
        )
          await ctx.fs.chmod(dest, 0o755)
      }
    }

    // Multiple inputs with -c or -S and no -o: compile each to cwd/<stem>.{o,s}
    if ((compileOnly || asmOnly) && !hasOutput && inputs.length > 1 && !usesStdin) {
      const suffix = asmOnly ? '.s' : '.o'
      const nonInputArgs = translated.filter((a) => !inputs.some((inp) => a === wsPath(inp)))
      for (const inp of inputs) {
        const outPath = ctx.resolve(defaultObjectName(inp, suffix))
        const singleArgs = [...nonInputArgs, wsPath(inp), '-o', wsPath(outPath)]
        const res = await runner(
          {
            args: singleArgs,
            cwd: ctx.cwd,
            files: [...mounted.entries()],
            tool,
          },
          ctx.signal,
        )
        if (res.stdout) ctx.stdout.write(unwsText(res.stdout))
        if (res.stderr) ctx.stderr.write(unwsText(res.stderr))
        if (res.exitCode !== 0) return res.exitCode
        await writeOutputs(res.files, mounted, false)
      }
      return 0
    }

    // Multi-TU compile+link decomposition: compile each source TU separately with -c so shared
    // project translation units hit the LRU cache across harnesses (e.g. mvcc-lsm-compaction),
    // then link all resulting objects in a single fast link invocation.
    const canDecompose =
      isLinking &&
      options?.cache !== false &&
      sourceInputs.length >= 2 &&
      !usesStdin &&
      !writesDeps &&
      !hasExplicitLang &&
      !hasUnsafeDecompFlag &&
      !sourceInputs.some((src) => {
        const raw = mounted.get(WS_PREFIX + src)
        return raw !== undefined && SOURCE_INCLUDE_RE.test(decode(raw))
      })

    if (canDecompose) {
      const sourceWsKeys = new Set(sourceInputs.map((s) => WS_PREFIX + s))
      const baseTuFiles: [string, Uint8Array][] = []
      for (const [key, data] of mounted.entries()) {
        if (sourceWsKeys.has(key) || SOURCE_FILE_RE.test(key)) continue
        if (explicitOutput && key === WS_PREFIX + explicitOutput) continue
        if (/\.(o|a|wasm)$/.test(key)) continue
        if (
          data.length >= 4 &&
          data[0] === 0 &&
          data[1] === 0x61 &&
          data[2] === 0x73 &&
          data[3] === 0x6d
        )
          continue
        baseTuFiles.push([cwdRelativeKey(key, ctx.cwd), data])
      }

      const compileFlags: string[] = []
      for (const item of parsed) {
        if (item.kind === 'compile' || item.kind === 'both') compileFlags.push(...item.args)
        else if (item.kind === 'compile-path') {
          const mapped = cwdRelativePath(item.resolved, ctx.cwd)
          if (item.attached) compileFlags.push(item.flag + mapped)
          else compileFlags.push(item.flag, mapped)
        }
      }

      const compiledObjects = new Map<string, Uint8Array>()
      for (const src of sourceInputs) {
        const srcKey = WS_PREFIX + src
        const srcBytes = mounted.get(srcKey)
        const tuFiles: [string, Uint8Array][] = [...baseTuFiles]
        if (srcBytes) tuFiles.push([cwdRelativeKey(srcKey, ctx.cwd), srcBytes])
        const tuTool = tool === 'clang++' || CPP_FILE_RE.test(src) ? 'clang++' : 'clang'
        const tuArgs = [
          ...compileFlags,
          '-c',
          cwdRelativePath(src, ctx.cwd),
          '-o',
          '/__ws_obj/tu.o',
        ]
        const tuResult = await runner(
          {
            args: tuArgs,
            cwd: '/' + WS_CWD_PREFIX,
            files: tuFiles,
            tool: tuTool,
          },
          ctx.signal,
        )
        if (tuResult.stdout) ctx.stdout.write(unwsText(tuResult.stdout))
        if (tuResult.stderr) ctx.stderr.write(unwsText(tuResult.stderr))
        if (tuResult.exitCode !== 0) return tuResult.exitCode
        const obj = tuResult.files.find(([p]) => p === '__ws_obj/tu.o')?.[1]
        if (!obj) return 1
        compiledObjects.set(src, obj)
      }

      const linkMounted = new Map<string, Uint8Array>()
      const linkArgs: string[] = []
      let objIdx = 0
      for (const item of parsed) {
        if (item.kind === 'link' || item.kind === 'both') {
          linkArgs.push(...item.args)
        } else if (item.kind === 'link-path') {
          const mapped = wsPath(item.resolved)
          if (item.attached) linkArgs.push(item.flag + mapped)
          else linkArgs.push(item.flag, mapped)
          const prefix = WS_PREFIX + item.resolved + '/'
          for (const [k, v] of mounted.entries()) {
            if (k.startsWith(prefix)) linkMounted.set(k, v)
          }
        } else if (item.kind === 'input') {
          if (item.isSource) {
            const objPath = '__ws_obj/tu_' + objIdx++ + '.o'
            linkMounted.set(objPath, compiledObjects.get(item.resolved)!)
            linkArgs.push('/' + objPath)
          } else {
            const key = WS_PREFIX + item.resolved
            const bytes = mounted.get(key)
            if (bytes) linkMounted.set(key, bytes)
            linkArgs.push(wsPath(item.resolved))
          }
        }
      }
      if (explicitOutput) linkArgs.push('-o', wsPath(explicitOutput))
      if (cppInputs && !nostdlib) {
        const stub = await getCxaStub(runner, isDefault, ctx.signal)
        if (stub) {
          linkMounted.set('__ws_rt/__cxa_stub.o', stub)
          linkArgs.push('/__ws_rt/__cxa_stub.o')
        }
      }

      const linkResult = await runner(
        {
          args: linkArgs,
          cwd: ctx.cwd,
          files: [...linkMounted.entries()],
          tool,
        },
        ctx.signal,
      )
      if (linkResult.stdout) ctx.stdout.write(unwsText(linkResult.stdout))
      if (linkResult.stderr) ctx.stderr.write(unwsText(linkResult.stderr))
      if (linkResult.exitCode === 0) await writeOutputs(linkResult.files, linkMounted, true)
      return linkResult.exitCode
    }

    const runArgs = [...translated]
    if (isLinking && cppInputs && !nostdlib) {
      const stub = await getCxaStub(runner, isDefault, ctx.signal)
      if (stub) {
        mounted.set('__ws_rt/__cxa_stub.o', stub)
        runArgs.push('/__ws_rt/__cxa_stub.o')
      }
    }

    const stdinBytes = usesStdin ? encode(await ctx.stdin.text()) : undefined
    const result = await runner(
      {
        args: runArgs,
        cwd: ctx.cwd,
        files: [...mounted.entries()],
        ...(stdinBytes !== undefined ? { stdin: stdinBytes } : {}),
        tool,
      },
      ctx.signal,
    )

    if (result.stdout) ctx.stdout.write(unwsText(result.stdout))
    if (result.stderr) ctx.stderr.write(unwsText(result.stderr))

    if (result.exitCode === 0) await writeOutputs(result.files, mounted, isLinking)
    return result.exitCode
  }
}

function createBinutilHandler(
  tool: string,
  runnerInfo: { isDefault: boolean; runner: Cc.Runner },
  options?: Cc.Options,
): CommandHandler {
  return async (ctx) => {
    if (options?.unavailable) throw new CommandError(options.unavailable, 1)
    const mounted = new Map<string, Uint8Array>()
    const budget = { bytes: 0, files: 0 }
    const translated: string[] = []
    for (let i = 0; i < ctx.args.length; i++) {
      const arg = ctx.args[i]!
      if (arg === '-o' && i + 1 < ctx.args.length) {
        const resolved = ctx.resolve(ctx.args[++i]!)
        translated.push('-o', wsPath(resolved))
        continue
      }
      if (!arg.startsWith('-') && !(tool === 'ar' && i === 0)) {
        const resolved = ctx.resolve(arg)
        const stat = await ctx.fs.stat(resolved).catch(() => null)
        if (stat?.kind === 'file') await mountPath(ctx.fs, resolved, mounted, budget, 0)
        translated.push(wsPath(resolved))
        continue
      }
      translated.push(arg)
    }
    if (ctx.cwd !== '/' && ctx.cwd !== '/usr')
      await mountPath(ctx.fs, ctx.cwd, mounted, budget, ctx.cwd === '/tmp' ? 1 : 3)

    const result = await runnerInfo.runner(
      {
        args: translated,
        cwd: ctx.cwd,
        files: [...mounted.entries()],
        tool,
      },
      ctx.signal,
    )
    if (result.stdout) ctx.stdout.write(unwsText(result.stdout))
    if (result.stderr) ctx.stderr.write(unwsText(result.stderr))
    if (result.exitCode === 0) {
      for (const [relPath, bytes] of result.files) {
        if (!relPath.startsWith(WS_PREFIX + '/')) continue
        const before = mounted.get(relPath)
        if (before && sameBytes(before, bytes)) continue
        const dest = '/' + relPath.slice(WS_PREFIX.length + 1)
        await mkdirs(ctx.fs, parentOf(dest))
        await ctx.fs.write(dest, bytes)
      }
    }
    return result.exitCode
  }
}

export function ccCommands(options?: Cc.Options): Record<string, CommandHandler> {
  const runnerInfo = makeRunner(options)
  const c = createCompilerHandler('clang', runnerInfo, options)
  const cxx = createCompilerHandler('clang++', runnerInfo, options)
  return {
    ar: createBinutilHandler('ar', runnerInfo, options),
    'c++': cxx,
    'c++filt': createBinutilHandler('c++filt', runnerInfo, options),
    cc: c,
    clang: c,
    'clang++': cxx,
    'g++': cxx,
    gcc: c,
    nm: createBinutilHandler('nm', runnerInfo, options),
    objcopy: createBinutilHandler('objcopy', runnerInfo, options),
    objdump: createBinutilHandler('objdump', runnerInfo, options),
    ranlib: createBinutilHandler('ranlib', runnerInfo, options),
    size: createBinutilHandler('size', runnerInfo, options),
    strip: createBinutilHandler('strip', runnerInfo, options),
    'wasm-ld': createBinutilHandler('wasm-ld', runnerInfo, options),
  }
}
