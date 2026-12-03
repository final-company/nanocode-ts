import * as Cc from '../../Cc.ts'
import type { FileSystem } from '../../FileSystem.ts'
import { encode, parentOf } from '../Fs.ts'
import { CommandError, type CommandContext, type CommandHandler } from '../Shell.ts'
import { mkdirs } from './files.ts'

const WS_PREFIX = '__ws'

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
  '-ldl',
  '-lnsl',
  '-lpthread',
  '-lresolv',
  '-lrt',
  '-lutil',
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

const IGNORED_PREFIXES = [
  '-march=',
  '-mcpu=',
  '-mtune=',
  '-Wl,-rpath',
  '-Wl,-z,',
  '-Wl,--as-needed',
  '-Wl,--no-as-needed',
]

const VALUE_FLAGS = new Set([
  '-D',
  '-I',
  '-L',
  '-MF',
  '-MT',
  '-MQ',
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

const PATH_PREFIX_FLAGS = ['-I', '-L', '-isystem', '-iquote', '-include', '-o']

const MAX_MOUNT_BYTES = 32 * 1024 * 1024
const MAX_MOUNT_FILES = 4000

let cxaStubCache: Promise<Uint8Array | undefined> | undefined

function wsPath(absolute: string): string {
  return '/' + WS_PREFIX + (absolute.startsWith('/') ? absolute : '/' + absolute)
}

function unwsText(text: string): string {
  return text.replaceAll('/' + WS_PREFIX + '/', '/').replaceAll(WS_PREFIX + '/', '/')
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

async function mountPath(
  fs: FileSystem,
  absolute: string,
  into: Map<string, Uint8Array>,
  budget: { bytes: number; files: number },
  depth: number,
): Promise<void> {
  if (budget.files >= MAX_MOUNT_FILES || budget.bytes >= MAX_MOUNT_BYTES) return
  const key = WS_PREFIX + (absolute.startsWith('/') ? absolute : '/' + absolute)
  if (into.has(key)) return
  const info = await fs.stat(absolute).catch(() => null)
  if (!info) return
  if (info.kind === 'file') {
    if (budget.bytes + info.size > MAX_MOUNT_BYTES) return
    const data = await fs.read(absolute).catch(() => null)
    if (!data) return
    into.set(key, data)
    budget.files++
    budget.bytes += data.length
    return
  }
  if (info.kind === 'directory' && depth > 0) {
    const entries = await fs.list(absolute).catch(() => [])
    for (const entry of entries) {
      if (entry === '.git' || entry === 'node_modules' || entry === '__pycache__') continue
      await mountPath(fs, (absolute === '/' ? '' : absolute) + '/' + entry, into, budget, depth - 1)
    }
  }
}

async function getCxaStub(run: Cc.Runner, signal: AbortSignal): Promise<Uint8Array | undefined> {
  cxaStubCache ??= (async () => {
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
    cxaStubCache = undefined
    return undefined
  })
  return cxaStubCache
}

function defaultObjectName(sourcePath: string, suffix: string): string {
  const base = sourcePath.split('/').pop() ?? sourcePath
  const dot = base.lastIndexOf('.')
  return (dot > 0 ? base.slice(0, dot) : base) + suffix
}

function createCompilerHandler(tool: 'clang' | 'clang++', options?: Cc.Options): CommandHandler {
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
    let usesStdin = false
    const translated: string[] = []
    const mountDirs = new Set<string>([ctx.cwd])
    const mountFiles = new Set<string>()
    const inputs: string[] = []
    let cppInputs = tool === 'clang++'

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      if (IGNORED_FLAGS.has(arg) || IGNORED_PREFIXES.some((p) => arg.startsWith(p))) continue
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
      if (arg === '-fsyntax-only') {
        syntaxOnly = true
        translated.push(arg)
        continue
      }
      if (arg === '-nostdlib' || arg === '-nostartfiles' || arg === '-ffreestanding') {
        nostdlib = true
        translated.push(arg)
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
          } else if (arg === '-include' || arg === '-imacros') {
            mountFiles.add(resolved)
            mountDirs.add(parentOf(resolved))
          } else if (arg !== '-MF') {
            mountDirs.add(resolved)
          }
          translated.push(arg, wsPath(resolved))
        } else translated.push(arg, next)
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
            } else if (prefix === '-include') {
              mountFiles.add(resolved)
              mountDirs.add(parentOf(resolved))
            } else {
              mountDirs.add(resolved)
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
        continue
      }

      const resolved = ctx.resolve(arg)
      inputs.push(resolved)
      mountFiles.add(resolved)
      mountDirs.add(parentOf(resolved))
      if (/\.(cc|cpp|cxx|C|hh|hpp|hxx)$/.test(resolved)) cppInputs = true
      translated.push(wsPath(resolved))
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

    const runner: Cc.Runner = options?.run ?? ((req) => Cc.runLocal(req))

    const mounted = new Map<string, Uint8Array>()
    const budget = { bytes: 0, files: 0 }
    for (const file of mountFiles) await mountPath(ctx.fs, file, mounted, budget, 0)
    for (const dir of mountDirs) {
      if (dir === '/' || dir === '/usr' || dir === '/tmp') continue
      await mountPath(ctx.fs, dir, mounted, budget, 6)
    }

    const runArgs = [...translated]
    if (isLinking && cppInputs && !nostdlib) {
      const stub = await getCxaStub(runner, ctx.signal)
      if (stub) {
        mounted.set('__ws_rt/__cxa_stub.o', stub)
        runArgs.push('/__ws_rt/__cxa_stub.o')
      }
    }

    const stdinBytes = usesStdin ? encode(await ctx.stdin.text()) : undefined
    const result = await runner(
      {
        args: runArgs,
        files: [...mounted.entries()],
        ...(stdinBytes !== undefined ? { stdin: stdinBytes } : {}),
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
        if (
          isLinking &&
          ctx.fs.chmod &&
          (dest === explicitOutput ||
            (bytes.length >= 4 &&
              bytes[0] === 0 &&
              bytes[1] === 0x61 &&
              bytes[2] === 0x73 &&
              bytes[3] === 0x6d))
        )
          await ctx.fs.chmod(dest, 0o755)
      }
    }
    return result.exitCode
  }
}

function createBinutilHandler(tool: string, options?: Cc.Options): CommandHandler {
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
    if (ctx.cwd !== '/' && ctx.cwd !== '/usr' && ctx.cwd !== '/tmp')
      await mountPath(ctx.fs, ctx.cwd, mounted, budget, 3)

    const runner: Cc.Runner = options?.run ?? ((req) => Cc.runLocal(req))
    const result = await runner(
      {
        args: translated,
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
  const c = createCompilerHandler('clang', options)
  const cxx = createCompilerHandler('clang++', options)
  return {
    ar: createBinutilHandler('ar', options),
    'c++': cxx,
    'c++filt': createBinutilHandler('c++filt', options),
    cc: c,
    clang: c,
    'clang++': cxx,
    'g++': cxx,
    gcc: c,
    nm: createBinutilHandler('nm', options),
    objcopy: createBinutilHandler('objcopy', options),
    objdump: createBinutilHandler('objdump', options),
    ranlib: createBinutilHandler('ranlib', options),
    size: createBinutilHandler('size', options),
    strip: createBinutilHandler('strip', options),
    'wasm-ld': createBinutilHandler('wasm-ld', options),
  }
}
